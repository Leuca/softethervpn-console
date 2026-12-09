import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { buildGatewayServer } from '../dist/server.js';
import { UpstreamCertificateError } from '../dist/upstreamTls.js';

const position = (id) => 'softether-vpn-console.position.' + id;
const saved = (page, id) => page.evaluate((key) => sessionStorage.getItem(key), position(id));

async function pauseNext(page, url) {
  const held = Promise.withResolvers();
  await page.route(url, (route) => held.resolve(route), { times: 1 });
  return { request: held.promise };
}

async function fixture(t) {
  let rejectedPort;
  const gateway = buildGatewayServer({
    frontendRoot:
      process.env.FRONTEND_ROOT || fileURLToPath(new URL('../../dist/', import.meta.url)),
    rpcForwarder: async (session, body) => {
      if (session.port === rejectedPort) {
        throw new UpstreamCertificateError('Invalid certificate purpose');
      }
      const { id, method } = JSON.parse(body);
      return {
        statusCode: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: method === 'GetCaps' ? { CapsList: [] } : {},
        }),
      };
    },
  });
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined,
    channel: process.env.CHROME_BIN ? undefined : 'chrome',
  });
  t.after(async () => {
    try {
      await browser.close();
    } finally {
      await gateway.close();
    }
  });
  const origin = await gateway.listen({ host: '127.0.0.1', port: 0 });
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const login = async (port, client = context.request) => {
    const response = await client.post(origin + '/login', {
      data: { host: '127.0.0.1', port, hub: '', password: 'fixture', allowSelfSigned: false },
    });
    assert.equal(response.status(), 200);
    return (await response.json()).connectionId;
  };
  const a = await login(443),
    b = await login(5555);
  const visit = async (page, id, hash) => {
    await page.goto(origin + '/?connection=' + id + hash);
    await page.waitForFunction(
      ([key, route]) => sessionStorage.getItem(key) === route,
      [position(id), hash],
    );
  };
  const first = await context.newPage(),
    second = await context.newPage();
  const disconnect = async () => {
    await first.getByRole('button', { name: /Switch connection/ }).click();
    await first.getByRole('menuitem', { name: 'Disconnect this connection' }).click();
    await first.getByRole('button', { name: 'Log in' }).waitFor();
  };
  return { a, b, first, second, visit, disconnect, browser, origin, login,
    rejectCertificate(port) { rejectedPort = port; },
  };
}

test('a TLS rejection warns both tabs on A and leaves B connected', { timeout: 30000 }, async (t) => {
  const { a, b, first, second, visit, origin, rejectCertificate } = await fixture(t);
  const third = await first.context().newPage();
  for (const [tab, id] of [[first, a], [second, a], [third, b]]) {
    await visit(tab, id, '#/settings/about');
  }
  rejectCertificate(443);
  await first.evaluate(() => { location.hash = '#/settings/listeners'; });
  for (const page of [first, second]) {
    await page.getByText(/Server certificate could not be verified/).waitFor();
    assert.equal(await page.getByLabel('Server host', { exact: true }).inputValue(), '127.0.0.1');
  }
  await third.getByRole('button', { name: /Switch connection: 127\.0\.0\.1:5555/ }).waitFor();
  const status = await third.request.get(origin + '/api/connections/' + b + '/session');
  assert.equal((await status.json()).authenticated, true);
});

test('strict recovery survives the reporting tab closing before its RPC response', { timeout: 30000 }, async (t) => {
  const { a, b, first, second, visit, origin, rejectCertificate } = await fixture(t);
  for (const page of [first, second]) await visit(page, a, '#/settings/about');
  await second.evaluate(() => localStorage.setItem('softether-vpn-console.managed-login-hints',
    JSON.stringify({ host: 'different.test', port: 5555, hub: 'OTHER', allowSelfSigned: true })));
  const rejected = Promise.withResolvers();
  await first.route('**/rpc', async route => {
    try {
      const response = await route.fetch();
      assert.equal(response.headers()['x-gateway-connection'], 'certificate-unverified');
      rejected.resolve();
      // Do not deliver the gateway response to the page.
    } catch (error) { rejected.reject(error); }
  });
  rejectCertificate(443);
  await first.evaluate(() => { location.hash = '#/settings/listeners'; });
  await rejected.promise;
  await first.close();
  await second.evaluate(() => { location.hash = '#/settings/listeners'; });
  const checkRecovery = async () => {
    await second.getByText(/Server certificate could not be verified/).waitFor();
    assert.equal(await second.getByLabel('Server host', { exact: true }).inputValue(), '127.0.0.1');
    assert.equal(await second.locator('#managed-login-allow-self-signed').isChecked(), false);
  };
  await checkRecovery();
  await second.route(`**/api/connections/${a}/session`, route => route.fulfill({
    status: 200, contentType: 'application/json', body: '{}',
  }), { times: 1 });
  await second.reload();
  const retry = second.getByRole('button', { name: 'Retry session check' });
  await retry.waitFor();
  assert.equal(await second.getByLabel('Password', { exact: true }).count(), 0);
  assert.equal(await second.evaluate(key => localStorage.getItem(key), 'softether-vpn-console.connection.' + a), 'recovery');
  await retry.click();
  await checkRecovery();
  const status = await second.request.get(origin + '/api/connections/' + b + '/session');
  assert.equal((await status.json()).authenticated, true);

});

test('disconnect all from B clears the failed endpoint in A and after reload', { timeout: 30000 }, async (t) => {
  const { a, b, first: other, second, visit, origin, rejectCertificate } = await fixture(t);
  await visit(second, a, '#/settings/about');
  await visit(other, b, '#/settings/about');
  rejectCertificate(443);
  await second.evaluate(() => { location.hash = '#/settings/listeners'; });
  await second.getByText(/Server certificate could not be verified/).waitFor();
  await other.getByRole('button', { name: /Switch connection/ }).click();
  await other.getByText('Checking connections...').waitFor({state: 'hidden'});
  assert.equal(await other.getByRole('menuitem', {name: /127\.0\.0\.1:443/}).count(), 0);
  await other.getByRole('menuitem', {name: 'Disconnect all connections'}).click();
  await second.route(`**/api/connections/${a}/session`, route => route.fulfill({
    status: 503, body: 'Unavailable',
  }), { times: 1 });
  await other.getByRole('dialog').getByRole('button', {name: 'Disconnect all', exact: true}).click();
  await other.getByRole('button', {name: 'Log in', exact: true}).waitFor();
  const retry = second.getByRole('button', {name: 'Retry session check'});
  await retry.waitFor();
  assert.equal(await second.getByLabel('Server host', {exact: true}).count(), 0);
  assert.equal(await second.getByRole('button', {name: 'Log in', exact: true}).count(), 0);
  await retry.click();
  assert.equal(await second.getByLabel('Server host', {exact: true}).inputValue(), '');
  assert.equal(await second.getByText(/Server certificate could not be verified/).count(), 0);
  for (const id of [a, b]) {
    assert.deepEqual(await (await second.request.get(origin + '/api/connections/' + id + '/session')).json(),
      { authenticated: false });
  }
  await second.reload();
  assert.equal(await second.getByLabel('Server host', {exact: true}).inputValue(), '');
});

test('disconnect removes A in both tabs without losing either location for B', async (t) => {
  const { a, b, first, second, visit, disconnect } = await fixture(t);
  const firstB = '#/settings/about',
    secondB = '#/settings/listeners';
  await visit(first, b, firstB);
  await visit(first, a, '#/hubs/FIRST?tab=users');
  await visit(second, a, '#/hubs/SECOND?tab=groups');
  await visit(second, b, secondB);
  await disconnect();
  for (const [page, expectedB] of [
    [first, firstB],
    [second, secondB],
  ]) {
    await page.waitForFunction((key) => sessionStorage.getItem(key) === null, position(a), {
      timeout: 5000,
    });
    assert.equal(await saved(page, b), expectedB);
  }
  assert.equal(
    await second.getByRole('button', { name: /Switch connection: 127\.0\.0\.1:5555/ }).count(),
    1,
  );
});

test('a tab reloading B catches up on the disconnect of A', { timeout: 30000 }, async (t) => {
  const { a, b, first, second, visit, disconnect } = await fixture(t);
  await visit(first, a, '#/settings/about');
  await visit(second, a, '#/hubs/PRIVATE?tab=users');
  await visit(second, b, '#/settings/listeners');
  const held = await pauseNext(second, '**/main.bundle.js');
  await second.reload({ waitUntil: 'commit' });
  const script = await held.request;
  await disconnect();
  await script.continue();
  await second.getByRole('button', { name: /Switch connection: 127\.0\.0\.1:5555/ }).waitFor();
  assert.equal(await saved(second, a), null);
  assert.equal(await saved(second, b), '#/settings/listeners');
});

test('confirmed logout forgets navigation during revalidation', { timeout: 30000 }, async (t) => {
  const { a, b, first, second, visit, disconnect } = await fixture(t);
  await visit(first, a, '#/settings/about');
  await visit(second, b, '#/settings/listeners');
  await visit(second, a, '#/hubs/PRIVATE?tab=groups');
  await second.getByRole('tab', { name: 'Users', exact: true }).waitFor();
  const held = await pauseNext(second, `**/api/connections/${a}/session`);
  // Only the session check should confirm logout in this scenario, not a tab's data RPC.
  const resumeRpc = Promise.withResolvers();
  await second.route(`**/api/connections/${a}/rpc`, async route => {
    await resumeRpc.promise;
    await route.continue();
  });
  try {
    await disconnect();
    const check = await held.request;
    await second.getByRole('tab', { name: 'Users', exact: true }).click();
    await second.waitForFunction(
      (key) => sessionStorage.getItem(key) === '#/hubs/PRIVATE?tab=users',
      position(a),
    );
    await check.continue();
    await second.getByRole('button', { name: 'Log in' }).waitFor();
  } finally {
    resumeRpc.resolve();
    await second.unrouteAll({ behavior: 'wait' });
  }
  assert.equal(await saved(second, a), null);
  assert.equal(await saved(second, b), '#/settings/listeners');
});

test('disconnect all signs out both tabs but not another browser', { timeout: 30000 }, async (t) => {
  const { a, b, first, second, visit, browser, origin, login } = await fixture(t);
  const other = await browser.newContext();
  const otherId = await login(443, other.request);
  await first.setViewportSize({ width: 390, height: 844 });
  for (const page of [first, second]) {
    await visit(page, a, '#/settings/about');
    await visit(page, b, '#/settings/listeners');
  }
  await visit(first, a, '#/settings/about');
  await first.getByRole('button', { name: /Switch connection/ }).click();
  await first.getByRole('menuitem', { name: 'Disconnect all connections' }).click();
  const dialog = first.getByRole('dialog', { name: /Disconnect all\?/ });
  await dialog.getByRole('button', { name: 'Cancel' }).waitFor();
  await first.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Cancel');
  assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth));
  assert.ok(await dialog.getByText('Disconnect all?', { exact: true })
    .evaluate((node) => node.scrollWidth <= node.clientWidth));
  const held = await pauseNext(first, `**/api/connections/${b}/logout`);
  await dialog.getByRole('button', { name: 'Disconnect all', exact: true }).click();
  const pending = await held.request;
  const loginButton = first.getByRole('button', { name: 'Log in' });
  await loginButton.waitFor();
  assert.ok(await loginButton.isDisabled());
  await pending.continue();
  for (const page of [first, second]) {
    await page.getByRole('button', { name: 'Log in' }).waitFor();
    await page.waitForFunction(
      (keys) => keys.every((key) => sessionStorage.getItem(key) === null),
      [position(a), position(b)],
    );
  }
  const response = await other.request.get(origin + '/api/connections/' + otherId + '/session');
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).authenticated, true);
});

test('cancelling disconnect all returns focus to the switcher', async (t) => {
  const { a, first, visit } = await fixture(t);
  await visit(first, a, '#/settings/about');
  const toggle = first.getByRole('button', { name: /Switch connection/ });
  for (const escape of [true, false]) {
    await toggle.click();
    await first.getByRole('menuitem', { name: 'Disconnect all connections' }).click();
    const cancel = first.getByRole('button', { name: 'Cancel', exact: true });
    await cancel.waitFor();
    if (escape) await cancel.press('Escape');
    else await cancel.click();
    await first.waitForFunction(() => document.activeElement?.matches('.se-connections__toggle'));
    assert.ok(await toggle.isEnabled());
  }
});

test('the login page blocks disconnect all while a login is in flight', async (t) => {
  const { a, first, visit, origin } = await fixture(t);
  await visit(first, a, '#/settings/about');
  await first.goto(origin);
  const toggle = first.getByRole('button', { name: /Open connections/ });
  const submit = first.getByRole('button', { name: 'Log in', exact: true });
  await first.getByLabel('Server host', { exact: true }).fill('127.0.0.1');
  await first.getByLabel('Password', { exact: true }).fill('fixture');
  const held = await pauseNext(first, '**/login');
  await submit.click();
  const request = await held.request;
  assert.ok(await toggle.isDisabled());
  await request.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
  await first.getByText('Check the server administrator password, then try again.').waitFor();
  await toggle.click();
  await first.getByRole('menuitem', { name: 'Disconnect all connections' }).click();
  await first.getByRole('button', { name: 'Disconnect all', exact: true }).click();
  await toggle.waitFor({ state: 'hidden' });
  const response = await first.request.get(origin + '/api/connections/' + a + '/session');
  assert.equal((await response.json()).authenticated, false);
});

test('without local storage each tab can disconnect only its own session', async (t) => {
  const { a, b, first, second, visit, disconnect, origin } = await fixture(t);
  await first.context().addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('Storage disabled', 'SecurityError'); },
  }));
  await visit(first, a, '#/settings/about');
  await visit(second, b, '#/settings/about');
  const toggle = first.getByRole('button', { name: /Switch connection/ });
  await toggle.click();
  await first.getByRole('menuitem', { name: 'Disconnect this connection' }).waitFor();
  assert.equal(await first.getByRole('menuitem', { name: 'Disconnect all connections' }).count(), 0);
  await toggle.click();
  await disconnect();
  const response = await second.request.get(origin + '/api/connections/' + b + '/session');
  assert.equal((await response.json()).authenticated, true);
});
