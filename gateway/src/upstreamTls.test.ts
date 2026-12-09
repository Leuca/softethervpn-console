import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);

it('recognizes an unhandled critical extension from the strict TLS handshake', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'console-tls-'));
  const cert = join(dir, 'cert.pem'), key = join(dir, 'key.pem');
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end(); });
  try {
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
      '-addext', '1.2.3.4.5=critical,ASN1:UTF8String:test', '-keyout', key, '-out', cert]);
    server.setSecureContext({ key: await readFile(key), cert: await readFile(cert) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // Node loads extra trust roots only at process startup.
    await exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { forwardRpcRequest } from './src/rpcProxy.ts';
      import { UpstreamCertificateError } from './src/upstreamTls.ts';
      await assert.rejects(forwardRpcRequest({
        host: 'localhost', port: ${(server.address() as AddressInfo).port}, hub: '',
        password: 'fixture', allowSelfSigned: false, resolvedAddresses: [{ address: '127.0.0.1', family: 4 }]
      }, '{}'), error => error instanceof UpstreamCertificateError &&
        /unhandled critical extension/i.test(error.cause.message));
    `], { env: { ...process.env, NODE_EXTRA_CA_CERTS: cert } });
    expect(requests).toBe(0);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
