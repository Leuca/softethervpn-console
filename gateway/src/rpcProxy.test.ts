import { describe, expect, it, vi } from 'vitest';
import { buildGatewayServer } from './server.js';
import { buildRpcRequestOptions } from './rpcProxy.js';
import { GatewaySession } from './sessions.js';
import { UpstreamResolver } from './upstreamResolution.js';
import { UpstreamCertificateError } from './upstreamTls.js';

const loginPayload = {
  host: 'vpn.example.com',
  port: 443,
  hub: '',
  password: 'secret',
  allowSelfSigned: true,
};

const storedSession: GatewaySession = {
  ...loginPayload,
  resolvedAddresses: [
    { address: '192.0.2.10', family: 4 },
    { address: '2001:db8::10', family: 6 },
  ],
  expiresAt: Date.now() + 60_000,
};

const upstreamResolver = new UpstreamResolver(async () => [{ address: '192.0.2.10', family: 4 }]);

describe('gateway RPC proxy', () => {
  it('requires an authenticated session', async () => {
    const forward = vi.fn();
    const server = buildGatewayServer({
      loginProbe: vi.fn().mockResolvedValue(undefined),
      rpcForwarder: forward,
      upstreamResolver,
    });

    try {
      const response = await server.inject({
        method: 'POST',
        url: '/api/connections/missing/rpc',
        payload: { jsonrpc: '2.0', method: 'Test', id: 1 },
      });

      expect(response.statusCode).toBe(401);
      expect(forward).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('forwards JSON-RPC through the server selected at login', async () => {
    const forward = vi.fn().mockResolvedValue({
      statusCode: 200,
      contentType: 'application/json',
      body: '{"jsonrpc":"2.0","result":{"value":1},"id":1}',
    });
    const server = buildGatewayServer({
      loginProbe: vi.fn().mockResolvedValue(undefined),
      rpcForwarder: forward,
      upstreamResolver,
    });

    try {
      const login = await server.inject({ method: 'POST', url: '/login', payload: loginPayload });
      const cookie = login.headers['set-cookie'] as string;
      const payload = JSON.stringify({ jsonrpc: '2.0', method: 'Test', params: {}, id: 1 });
      const response = await server.inject({
        method: 'POST',
        url: `/api/connections/${login.json().connectionId}/rpc`,
        headers: { cookie, 'content-type': 'text/plain' },
        payload,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ jsonrpc: '2.0', result: { value: 1 }, id: 1 });
      expect(forward).toHaveBeenCalledWith(
        expect.objectContaining({
          ...loginPayload,
          resolvedAddresses: [{ address: '192.0.2.10', family: 4 }],
        }),
        payload,
      );
    } finally {
      await server.close();
    }
  });

  it('keeps the session available after a transient upstream failure', async () => {
    const forward = vi.fn().mockRejectedValue(Object.assign(new Error('connection reset'), {
      code: 'ECONNRESET',
    }));
    const server = buildGatewayServer({
      loginProbe: vi.fn().mockResolvedValue(undefined),
      rpcForwarder: forward,
      upstreamResolver,
    });

    try {
      const login = await server.inject({
        method: 'POST', url: '/login', payload: { ...loginPayload, allowSelfSigned: false },
      });
      const cookie = login.headers['set-cookie'] as string;
      const failedRpc = await server.inject({
        method: 'POST',
        url: `/api/connections/${login.json().connectionId}/rpc`,
        headers: { cookie },
        payload: { jsonrpc: '2.0', method: 'Test', id: 1 },
      });
      const session = await server.inject({
        method: 'GET',
        url: `/api/connections/${login.json().connectionId}/session`,
        headers: { cookie },
      });

      expect(failedRpc.statusCode).toBe(502);
      expect(failedRpc.json()).toEqual({
        error: 'Unable to reach the selected SoftEther VPN Server.',
      });
      expect(session.json()).toEqual(login.json());
    } finally {
      await server.close();
    }
  });

  it('returns inactive when logout completes before TLS rejects an in-flight RPC', async () => {
    let signal!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { signal = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const server = buildGatewayServer({
      loginProbe: async () => {}, upstreamResolver,
      rpcForwarder: async () => { signal(); await held; throw new UpstreamCertificateError(); },
    });
    try {
      const login = await server.inject({ method: 'POST', url: '/login', payload: { ...loginPayload, allowSelfSigned: false } });
      const url = '/api/connections/' + login.json().connectionId;
      const headers = { cookie: login.headers['set-cookie'] as string };
      const pending = server.inject({ method: 'POST', url: url + '/rpc', headers, payload: { method: 'Test' } }).then(r => r);
      await started;
      expect((await server.inject({ method: 'POST', url: url + '/logout', headers })).statusCode).toBe(204);
      release();
      const late = await pending;
      expect(late.statusCode).toBe(401);
      expect(late.headers['x-gateway-connection']).toBe('inactive');
      expect((await server.inject({ url: url + '/session', headers })).json()).toEqual({ authenticated: false });
    } finally { release(); await server.close(); }
  });

  it('ends only the connection rejected by TLS and reports recovery only to its owner', async () => {
    const forward = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        body: '{"result":{"StrValue_str":"rotated.test"}}',
      })
      .mockRejectedValueOnce(new UpstreamCertificateError('untrusted certificate'))
      .mockResolvedValue({ statusCode: 200, body: '{"result":{}}' });
    const server = buildGatewayServer({
      loginProbe: vi.fn().mockResolvedValue(undefined),
      rpcForwarder: forward,
      upstreamResolver,
    });

    try {
      const connect = async (host: string) => {
        const login = await server.inject({
          method: 'POST',
          url: '/login',
          payload: { ...loginPayload, host, allowSelfSigned: false },
        });
        const url = `/api/connections/${login.json().connectionId}`;
        const headers = { cookie: login.headers['set-cookie'] as string };
        const rpc = (method: string, params = {}) => server.inject({
          method: 'POST',
          url: url + '/rpc',
          headers,
          payload: { jsonrpc: '2.0', method, params, id: 1 },
        });
        return { url, headers, rpc };
      };
      const a = await connect('vpn.example.com');
      const b = await connect('other.example.com');
      const rotated = await a.rpc('RegenerateServerCert', { StrValue_str: 'rotated.test' });
      expect(rotated.statusCode).toBe(200);
      expect(rotated.json()).toEqual({ result: { StrValue_str: 'rotated.test' } });
      const failed = await a.rpc('GetServerPublicCert');
      expect(failed.statusCode).toBe(502);
      expect(failed.headers['x-gateway-connection']).toBe('certificate-unverified');
      expect(failed.headers['set-cookie']).toBeUndefined();
      const session = await server.inject({ url: a.url + '/session', headers: a.headers });
      expect(session.json()).toEqual({ authenticated: false, certificateRecovery: {
        host: 'vpn.example.com', port: loginPayload.port, hub: loginPayload.hub,
      } });
      const foreign = await server.inject({ url: a.url + '/session', headers: b.headers });
      expect(foreign.json()).toEqual({ authenticated: false });
      const inactive = await a.rpc('Test');
      expect(inactive.statusCode).toBe(502);
      expect(inactive.headers['x-gateway-connection']).toBe('certificate-unverified');
      await server.inject({ method: 'POST', url: a.url + '/logout', headers: a.headers });
      expect((await a.rpc('Test')).headers['x-gateway-connection']).toBe('inactive');
      expect((await b.rpc('Test')).statusCode).toBe(200);
      expect(forward).toHaveBeenCalledTimes(3);
      for (const [credentials] of forward.mock.calls) {
        expect(buildRpcRequestOptions(credentials, '{}').rejectUnauthorized).toBe(true);
      }
    } finally {
      await server.close();
    }
  });

  it('builds SoftEther authentication and TLS options without an empty hub header', () => {
    const options = buildRpcRequestOptions(storedSession, '{}');

    expect(options.agent).toBe(false);
    expect(options.rejectUnauthorized).toBe(false);
    expect(options.hostname).toBe(loginPayload.host);
    expect(options.headers).toMatchObject({
      'X-VPNADMIN-PASSWORD': loginPayload.password,
    });
    expect(options.headers).not.toHaveProperty('X-VPNADMIN-HUBNAME');
  });

  it('defers every pinned lookup completion until request setup has finished', async () => {
    const options = buildRpcRequestOptions(storedSession, '{}');
    const ipv4OnlyOptions = buildRpcRequestOptions(
      {
        ...storedSession,
        resolvedAddresses: [storedSession.resolvedAddresses[0]],
      },
      '{}',
    );
    const allCallback = vi.fn();
    const singleCallback = vi.fn();
    const missingFamilyCallback = vi.fn();

    options.lookup?.(loginPayload.host, { all: true }, allCallback);
    options.lookup?.(loginPayload.host, { all: false, family: 4 }, singleCallback);
    ipv4OnlyOptions.lookup?.(loginPayload.host, { all: false, family: 6 }, missingFamilyCallback);

    expect(allCallback).not.toHaveBeenCalled();
    expect(singleCallback).not.toHaveBeenCalled();
    expect(missingFamilyCallback).not.toHaveBeenCalled();

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(allCallback).toHaveBeenCalledWith(null, storedSession.resolvedAddresses);
    expect(singleCallback).toHaveBeenCalledWith(null, '192.0.2.10', 4);
    expect(missingFamilyCallback).toHaveBeenCalledWith(expect.any(Error), '', 0);
    expect(missingFamilyCallback.mock.calls[0][0]).toMatchObject({ code: 'ENOTFOUND' });
  });
});
