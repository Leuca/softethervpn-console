import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

test('demo workflows stay in the browser and keep each sample server separate', async (t) => {
  const url = new URL(process.env.DEMO_URL || 'http://127.0.0.1:8080/');
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined,
    channel: process.env.CHROME_BIN ? undefined : 'chrome',
    args: ['--disable-dev-shm-usage'],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 375, height: 900 } });
  const unexpected = [];
  await context.route('**/*', (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (
      target.origin === url.origin && target.pathname.startsWith(url.pathname) &&
      request.method() === 'GET' && !['fetch', 'xhr'].includes(request.resourceType())
    ) return route.continue();
    unexpected.push(request.resourceType());
    return route.abort();
  });
  await context.exposeBinding('reportDemoPolicyViolation', (_, directive) => {
    unexpected.push(directive);
  });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      void window.reportDemoPolicyViolation(event.violatedDirective);
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const menu = (name) => page.getByRole('menuitem', { name, exact: true });
  const row = (note) => page.getByRole('row').filter({ hasText: note });
  const switcher = (name) => page.getByRole('button', { name: new RegExp('Switch connection: ' + name) });
  const go = async (hash) => {
    const next = new URL(page.url());
    next.hash = hash;
    await page.goto(next.href);
  };
  const hqAcl = '/hubs/ENGINEERING?tab=accesslist';

  async function login(host, password) {
    await page.getByRole('heading', { name: 'Connect to demo server' }).waitFor();
    await page.getByText('Use a made-up password. No VPN server is contacted.').waitFor();
    await page.getByLabel('Server host').fill(host);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await button('Log in').click();
    await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor();
    await page.getByText('Demo: Fictional data', { exact: true }).waitFor();
    assert(!JSON.stringify(await page.evaluate(() => ({ ...localStorage }))).includes(password));
  }
  async function openLogin(host) {
    await switcher(host).click();
    await menu('Connect another server').click();
    await page.getByRole('heading', { name: 'Connect to demo server' }).waitFor();
  }
  async function downloadCertificate(expectedHost) {
    await go('/settings/encryptionandnetwork');
    await page.getByRole('heading', { name: 'Server Certificate', exact: true }).waitFor();
    assert.equal(await button('Regenerate self-signed certificate').count(), 0);
    await button('View current certificate').click();
    const [download] = await Promise.all([page.waitForEvent('download'), button('Download (PEM)').click()]);
    const pem = await readFile(await download.path(), 'utf8');
    assert(!pem.includes('PRIVATE KEY'));
    const cert = new X509Certificate(pem);
    assert.equal(cert.checkHost(expectedHost), expectedHost);
    await page.keyboard.press('Escape');
    return cert.fingerprint256;
  }
  async function exportZip(name, cascade = false) {
    await button('Generate certificate').click();
    await button('Generate').click();
    if (cascade) await button('PKCS #12').click();
    await page.getByLabel(/^New archive password/).fill('made-up-archive-password');
    await button('Prepare PKCS #12').click();
    const [download] = await Promise.all([page.waitForEvent('download'), button('Download ZIP').click()]);
    assert.equal(download.suggestedFilename(), name + '-identity.zip');
    assert(await download.path());
    await button('Use certificate').click();
  }

  await page.goto(url.href);
  await login('hq.vpn.example', 'fake-headquarters-password');
  await go('/hubs');
  await button('Create Virtual Hub').click();
  await page.getByLabel('Virtual Hub name', { exact: true }).fill('LAB%2FQA');
  await button('Create').click();
  await button('LAB%2FQA').click();
  const literalHubStatus = page.getByRole('grid', { name: 'Status for LAB%2FQA', exact: true });
  await literalHubStatus.getByText('LAB%2FQA', { exact: true }).waitFor();
  await page.reload();
  await literalHubStatus.getByText('LAB%2FQA', { exact: true }).waitFor();
  const hqFingerprint = await downloadCertificate('hq.vpn.example');
  await go(hqAcl);
  await row('Engineering HTTPS').getByRole('button', { name: /Actions for rule/ }).click();
  await menu('Edit').click();
  await page.getByLabel('Memo').fill('Edited HQ HTTPS');
  await button('Save').click();
  await row('Edited HQ HTTPS').waitFor();
  await row('Edited HQ HTTPS').getByRole('button', { name: /Actions for rule/ }).click();
  await menu('Clone').click();
  await page.getByLabel('Memo').fill('Temporary clone');
  await page.getByRole('dialog').getByRole('button', { name: /^(Add|Create|Save)( rule)?$/i }).click();
  const clone = row('Temporary clone');
  await clone.waitFor();
  const active = clone.getByRole('switch', { name: /Rule \d+ active/ });
  assert(await active.isChecked());
  await active.press('Space');
  await page.waitForFunction((id) => !document.getElementById(id)?.checked, await active.getAttribute('id'));
  await clone.getByRole('button', { name: /Actions for rule/ }).click();
  await menu('Delete').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await clone.waitFor({ state: 'detached' });

  await openLogin('hq\\.vpn\\.example');
  await button('Branch admin').click();
  assert.equal(await page.getByLabel('Server host').inputValue(), 'branch.vpn.example');
  await button('Log in').click();
  await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor();
  await go('/hubs/BRANCH?tab=accesslist');
  await row('Branch office DNS').waitFor();
  assert.equal(await row('Edited HQ HTTPS').count(), 0);
  assert.notEqual(await downloadCertificate('branch.vpn.example'), hqFingerprint);
  await switcher('branch\\.vpn\\.example').click();
  await page.getByRole('menuitem', { name: /hq\.vpn\.example/ }).click();
  await row('Edited HQ HTTPS').waitFor();

  await go('/hubs/ENGINEERING?tab=sessions');
  const session = row('SID-ALEX-1');
  const actions = () => session.getByRole('button', { name: /kebab/i }).click();
  await actions();
  await menu('Session details').click();
  await page.getByRole('dialog').getByText('192.0.2.1', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await actions();
  await menu('Disconnect').click();
  await button('Disconnect').click();
  await session.waitFor({ state: 'detached' });

  await go('/hubs/ENGINEERING?tab=users');
  await page.getByRole('row', { name: /Alex Rivera/ }).waitFor();
  await page.getByRole('button', { name: 'New user', exact: true }).first().click();
  await page.getByRole('textbox', { name: 'User name', exact: true }).fill('demo-export');
  await page.getByRole('combobox', { name: 'Authentication method' })
    .selectOption({ label: 'User certificate' });
  await exportZip('demo-export');
  await button('Create').click();
  await page.getByRole('row', { name: /demo-export/ }).waitFor();

  await go('/hubs/ENGINEERING?tab=cascade');
  await row('Branch uplink').getByText('Online (simulated)').waitFor();
  await button('New cascade').click();
  await page.getByRole('textbox', { name: 'Setting name', exact: true }).fill('Demo certificate link');
  await page.getByRole('textbox', { name: 'Destination server host', exact: true }).fill('branch.vpn.example');
  await page.getByRole('textbox', { name: 'Destination virtual hub', exact: true }).fill('BRANCH');
  await page.getByRole('combobox', { name: 'Authentication method' }).selectOption('3');
  await page.getByLabel('Username', { exact: true }).fill('cascade-demo');
  await exportZip('cascade-demo', true);
  await button('Create').click();
  await row('Demo certificate link').getByText('Online (simulated)').waitFor();
  await page.reload();
  await row('Demo certificate link').getByText('Online (simulated)').waitFor();
  const stored = JSON.stringify(await page.evaluate(() => ({ ...sessionStorage })));
  assert(!stored.includes('ClientK_bin') && !stored.includes('made-up-archive-password'));

  await go('/');
  await button('Reset demo').click();
  await Promise.all([
    page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()),
    page.getByRole('dialog', { name: 'Reset demo?' }).getByRole('button', { name: 'Reset demo' }).click(),
  ]);
  await page.waitForLoadState();
  await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor();
  await go(hqAcl);
  await row('Engineering HTTPS').waitFor();
  assert.equal(await row('Edited HQ HTTPS').count(), 0);
  await go('/hubs/ENGINEERING?tab=sessions');
  await row('SID-ALEX-1').waitFor();

  for (const [online, status] of [[false, 'Hub offline'], [true, 'Online (simulated)']]) {
    await go('/hubs');
    const hubSwitch = page.getByRole('switch', { name: 'ENGINEERING online' });
    await hubSwitch.press('Space');
    await page.waitForFunction((checked) => {
      const input = document.getElementById('hub-online-ENGINEERING');
      return input && !input.disabled && input.checked === checked;
    }, online);
    await go('/hubs/ENGINEERING?tab=cascade');
    await row('Branch uplink').getByText(status, { exact: true }).waitFor();
  }

  await openLogin('hq\\.vpn\\.example');
  await button('Hub admin').click();
  assert.equal(await page.getByRole('textbox', { name: 'Virtual Hub', exact: true }).inputValue(), 'ENGINEERING');
  await button('Log in').click();
  await page.getByText('Hub Administrator', { exact: true }).waitFor();
  await go('/hubs');
  await row('ENGINEERING').waitFor();
  assert.equal(await row('OPERATIONS').count(), 0);
  assert.equal(await button('Create Virtual Hub').count(), 0);
  await switcher('hq\\.vpn\\.example').click();
  await menu('Disconnect all connections').click();
  await page.getByRole('dialog', { name: /Disconnect all\?/ })
    .getByRole('button', { name: 'Disconnect all', exact: true }).click();
  await page.getByRole('heading', { name: 'Connect to demo server' }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Open connections/ }).count(), 0);
  assert.deepEqual(unexpected, []);
});
