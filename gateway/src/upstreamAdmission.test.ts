import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildGatewayServer } from './server.js';
import { UpstreamBusyError, withUpstreamSlot } from './upstreamAdmission.js';
import { UpstreamResolver } from './upstreamResolution.js';

const credentials = {
  host: 'a.test',
  port: 443,
  hub: '',
  password: 'fixture',
  allowSelfSigned: true,
};
const pin = { address: '127.0.0.1', family: 4 as const };

it('shares listener slots between aliases, RPCs and probes before opening an upstream connection', async () => {
  const gateway = buildGatewayServer({ upstreamResolver: new UpstreamResolver(async () => [pin]) });
  const dir = mkdtempSync(join(tmpdir(), 'rpc-admission-'));
  const listeners: Server[] = [];
  const seen: string[][] = [[], []];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const keyFile = join(dir, 'key.pem');
    const cert = execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-subj',
        '/CN=localhost',
        '-days',
        '1',
        '-keyout',
        keyFile,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    for (const log of seen) {
      const server = createServer({ cert, key: readFileSync(keyFile) }, async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { id } = JSON.parse(Buffer.concat(chunks).toString());
        log.push(id);
        if (id.startsWith('held') || req.headers['x-vpnadmin-hubname'] === 'hold') await held;
        res.end(JSON.stringify({ result: {}, id }));
      });
      listeners.push(server);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    const login = async (host: string, listener = 0, hub = '') =>
      gateway.inject({
        method: 'POST',
        url: '/login',
        payload: {
          ...credentials,
          host,
          port: (listeners[listener].address() as AddressInfo).port,
          hub,
        },
      });
    const a = await login('a.test');
    const b = await login('b.test');
    const other = await login('a.test', 1);
    const rpc = async (session: typeof a, id: string) =>
      gateway.inject({
        method: 'POST',
        url: `/api/connections/${session.json().connectionId}/rpc`,
        headers: { cookie: session.headers['set-cookie'] as string },
        payload: { method: 'Test', id, params: {}, jsonrpc: '2.0' },
      });
    const pending = Array.from({ length: 7 }, (_, i) => rpc(i % 2 ? a : b, `held-${i}`));
    pending.push(login('b.test', 0, 'hold'));
    await vi.waitFor(() => expect(seen[0]).toHaveLength(10), { timeout: 5000 });
    const ninth = await rpc(a, 'ninth');
    expect(ninth.headers['x-gateway-admission']).toBe('busy');
    for (const busy of [ninth, await login('b.test')]) {
      expect(busy.statusCode).toBe(503);
      expect(busy.headers['retry-after']).toBe('1');
    }
    expect((await rpc(other, 'separate-port')).statusCode).toBe(200);
    expect(seen[0]).toHaveLength(10);
    expect(seen[1]).toEqual(['login-probe', 'separate-port']);
    release();
    expect((await Promise.all(pending)).every((reply) => reply.statusCode === 200)).toBe(true);
    expect((await rpc(a, 'recovered')).statusCode).toBe(200);
  } finally {
    release();
    await gateway.close();
    await Promise.all(listeners.map((s) => new Promise<void>((done) => s.close(() => done()))));
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

it('reserves overlapping DNS candidates atomically, including mapped IPv4, and releases on failure', async () => {
  const session = { ...credentials, resolvedAddresses: [pin] };
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const pending = Array.from({ length: 8 }, () => withUpstreamSlot(session, () => held));
  const run = vi.fn(async () => {});
  const other = { address: '2001:db8::1', family: 6 as const };
  try {
    await expect(
      withUpstreamSlot(
        { ...session, resolvedAddresses: [other, { address: '::ffff:7f00:1', family: 6 }] },
        run,
      ),
    ).rejects.toThrow(UpstreamBusyError);
    expect(run).not.toHaveBeenCalled();
    const second = { ...session, resolvedAddresses: [other] };
    for (let i = 0; i < 7; i++) pending.push(withUpstreamSlot(second, () => held));
    let fail!: (e: Error) => void;
    const failing = withUpstreamSlot(
      second,
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    const third = { ...session, port: 5555 };
    try {
      await expect(withUpstreamSlot(third, run)).rejects.toThrow(UpstreamBusyError);
      expect(run).not.toHaveBeenCalled();
    } finally {
      fail(new Error('upstream failure'));
      await expect(failing).rejects.toThrow('upstream failure');
    }
    await withUpstreamSlot(third, run);
    await withUpstreamSlot(second, run);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    release();
    await Promise.all(pending);
  }
});

it('keeps link-local listener budgets separate but charges name and index aliases together', async () => {
  const iface = (scopeid: number) => ({
    address: 'fe80::1',
    family: 'IPv6' as const,
    scopeid,
    cidr: 'fe80::1/64',
    mac: '00:00:00:00:00:00',
    internal: false,
    netmask: 'ffff:ffff:ffff:ffff::',
  });
  const names = vi
    .spyOn(os, 'networkInterfaces')
    .mockReturnValue({ eth0: [iface(2)], eth1: [iface(3)] });
  const scoped = (zone: string) => ({
    ...credentials,
    resolvedAddresses: [{ address: 'fe80::1%' + zone, family: 6 as const }],
  });
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const pending = Array.from({ length: 8 }, () => withUpstreamSlot(scoped('eth0'), () => held));
  const run = vi.fn(async () => {});
  try {
    await expect(withUpstreamSlot(scoped('2'), run)).rejects.toThrow(UpstreamBusyError);
    await withUpstreamSlot(scoped('eth1'), run);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    release();
    names.mockRestore();
    await Promise.all(pending);
  }
});
