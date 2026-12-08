import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { buildGatewayServer } from '../dist/server.js';

const position = (id) => 'softether-vpn-console.position.' + id;
const saved = (page, id) => page.evaluate((key) => sessionStorage.getItem(key), position(id));

async function pauseNext(page, url) {
  const held = Promise.withResolvers();
  await page.route(url, (route) => held.resolve(route), { times: 1 });
  return { request: held.promise };
}

async function fixture(t) {
  const gateway = buildGatewayServer({
    frontendRoot:
      process.env.FRONTEND_ROOT || fileURLToPath(new URL('../../dist/', import.meta.url)),
    rpcForwarder: async (_session, body) => {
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
  return { a, b, first, second, visit, disconnect, browser, origin, login };
}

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
  await disconnect();
  const check = await held.request;
  await second.getByRole('tab', { name: 'Users', exact: true }).click();
  await second.waitForFunction(
    (key) => sessionStorage.getItem(key) === '#/hubs/PRIVATE?tab=users',
    position(a),
  );
  await check.continue();
  await second.getByRole('button', { name: 'Log in' }).waitFor();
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
