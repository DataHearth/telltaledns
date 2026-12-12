// REQ: API-007, API-003, API-006, API-004, API-005, CLU-013, OBS-035 — the Settings pages and what their buttons do while a request
// runs and after a click: the download links are drawn as buttons (#203), a copy says Copied and the recovery codes can be copied
// (#204), a button that sends a request is disabled while it runs (#205), the captions of the Query handling cards are inside
// their cards (#206), Revoke asks twice (#207), a provider account's role says who sets it (#208), the group of an agent token is
// chosen from the groups there are (#209) and the audit log has a text filter (#210). The test server is the real one; where a
// test needs an answer it does not have (a provider row, a held request, an audit page of its own) it gives the page one with a
// route, as 16-provider-account.spec.ts does. Expects the admin 1-ui.spec.ts leaves; run alone, the first `beforeAll` makes it
// from the setup token. What a test makes it removes again.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { failOnPageErrors } from './page-errors';

failOnPageErrors(test);
test.use({ viewport: { width: 1280, height: 900 } });

const UI = resolve(import.meta.dirname, '../..');
const ADMIN = { user: 'admin', pass: 'correct horse battery' };

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  const page = await context.newPage();
  await page.goto('/');
  const welcome = page.getByRole('heading', { name: 'Welcome to TelltaleDNS' });
  await expect(welcome.or(page.getByRole('heading', { name: 'Sign in', exact: true }))).toBeVisible();
  if (await welcome.isVisible()) {
    const token = readFileSync(join(UI, '.e2e/data/setup-token'), 'utf8').trim();
    await page.getByLabel('Setup token').fill(token);
    await page.getByLabel('Admin username').fill(ADMIN.user);
    await page.getByLabel('Password (at least 10 characters)').fill(ADMIN.pass);
    await page.getByLabel('Repeat password').fill(ADMIN.pass);
    await page.getByRole('button', { name: 'Create admin and sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Dashboard' }).first()).toBeVisible({ timeout: 30_000 });
  }
  await context.close();
});

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Username', { exact: true }).fill(ADMIN.user);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.pass);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' }).first()).toBeVisible({ timeout: 30_000 });
}

/** What a control looks like, for comparing a link with the button beside it. */
const look = (l: Locator) =>
  l.evaluate((e) => {
    const c = getComputedStyle(e);
    return {
      radius: c.borderTopLeftRadius,
      minHeight: c.minHeight,
      border: `${c.borderTopWidth} ${c.borderTopStyle}`,
      background: c.backgroundColor,
      color: c.color,
      display: c.display === 'inline-block' || c.display === 'block' || c.display === 'flex' ? 'box' : c.display,
      height: Math.round(e.getBoundingClientRect().height),
    };
  });

// ---- #203: the download links use the button style

for (const [scheme, width] of [
  ['light', 1280],
  ['dark', 1280],
  ['light', 360],
] as const) {
  test(`api_007 the Backup download link is drawn like the buttons beside it (${scheme}, ${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page);
    await page.goto('/#/settings?tab=backup');
    const link = page.getByTestId('backup-tab').getByRole('link', { name: 'Download a backup' });
    const button = page.getByTestId('import-preview');
    await expect(link).toBeVisible();
    await expect(button).toBeVisible();
    // Neither is hovered: the pointer is where the sign-in button was.
    await page.mouse.move(1, 1);
    expect(await look(link)).toEqual(await look(button));
    const box = await link.boundingBox();
    expect(box!.x + box!.width, 'the link stays inside the page').toBeLessThanOrEqual(width);
  });
}

test('api_001 the download link of the API explorer is drawn like its buttons', async ({ page }) => {
  await signIn(page);
  await page.route(
    (url) => url.pathname === '/api/v1/system/interfaces',
    (route) => route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: { 'content-disposition': 'attachment; filename="ux-test.bin"' }, body: 'abc' }),
  );
  await page.goto('/#/settings?tab=tokens');
  await page.getByTestId('api-explorer-toggle').click();
  await page.getByTestId('explorer-search').fill('/api/v1/system/interfaces');
  await page.getByTestId('explorer-op-GET-/api/v1/system/interfaces').click();
  await page.getByTestId('explorer-send').click();
  const link = page.getByRole('link', { name: 'Download ux-test.bin' });
  await expect(link).toBeVisible();
  const send = await look(page.getByTestId('explorer-send'));
  const got = await look(link);
  expect({ radius: got.radius, minHeight: got.minHeight, border: got.border, display: got.display }).toEqual({ radius: send.radius, minHeight: send.minHeight, border: send.border, display: send.display });
});

test('api_005 no page marks a link class="button", a class the stylesheet has no rule for', () => {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.svelte') && /class="button"/.test(readFileSync(p, 'utf8'))) found.push(p);
    }
  };
  walk(join(UI, 'src'));
  expect(found).toEqual([]);
});

// ---- #204: a copy says so

const uniq = (p: string) => `${p}-${Date.now().toString(36)}`;
const csrfOf = async (page: Page) => ((await (await page.request.get('/api/v1/auth/status')).json()).csrfToken as string);
/** One round trip to the page: what it has already sent or drawn has been reported when this returns. */
const settle = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));

async function dropTokens(page: Page, prefix: string) {
  const csrf = await csrfOf(page);
  const items = ((await (await page.request.get('/api/v1/tokens')).json()).items ?? []) as { id: string; name: string }[];
  for (const t of items.filter((x) => x.name.startsWith(prefix))) await page.request.delete(`/api/v1/tokens/${t.id}`, { headers: { 'x-csrf-token': csrf } });
}
async function createTokenInPage(page: Page, name: string) {
  await page.getByLabel('Token name').fill(name);
  await page.getByRole('button', { name: 'Create token' }).click();
}

/** The page's answers for setting up two-factor: a secret, and ten recovery codes when the code is sent. */
const CODES = Array.from({ length: 10 }, (_, i) => `rc${String(i).padStart(2, '0')}-abcd-${1000 + i}`);
async function twoFactorStubs(page: Page) {
  await page.route(
    (url) => url.pathname === '/api/v1/auth/totp/setup',
    (route) => route.fulfill({ json: { secretBase32: 'JBSWY3DPEHPK3PXP', otpauthUrl: 'otpauth://totp/TelltaleDNS:admin?secret=JBSWY3DPEHPK3PXP' } }),
  );
  await page.route(
    (url) => url.pathname === '/api/v1/auth/totp/enable',
    (route) => route.fulfill({ json: { codes: CODES } }),
  );
}
async function showRecoveryCodes(page: Page) {
  await twoFactorStubs(page);
  await page.goto('/#/settings?tab=account');
  await page.getByRole('button', { name: 'Set up two-factor sign-in' }).click();
  await page.getByPlaceholder('123456').fill('123456');
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(page.getByText('Save these recovery codes now.')).toBeVisible();
}

test('api_003 Copy on a new API token says Copied, goes back to Copy, and the clipboard holds the token', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await signIn(page);
  await page.goto('/#/settings?tab=tokens');
  const name = uniq('ux-copy');
  try {
    await createTokenInPage(page, name);
    const notice = page.locator('.new-token');
    const token = ((await notice.locator('code.token').textContent()) ?? '').trim();
    expect(token).toMatch(/^tt_/);
    await notice.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(notice.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(token);
    // About two seconds later it reads Copy again.
    await expect(notice.getByRole('button', { name: 'Copy', exact: true })).toBeVisible({ timeout: 10_000 });
    // And the next token starts with Copy, however recent the copy was.
    await notice.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(notice.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
    await createTokenInPage(page, `${name}-b`);
    await expect(page.locator('.new-token').getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
    await expect(page.locator('.new-token').getByRole('button', { name: 'Copied', exact: true })).toHaveCount(0);
  } finally {
    await dropTokens(page, name);
  }
});

test('api_003 Copy codes copies the recovery codes one per line, and says Copied', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await signIn(page);
  await showRecoveryCodes(page);
  const notice = page.locator('.notice.warn', { hasText: 'Save these recovery codes now.' });
  await expect(notice.locator('ul.codes li')).toHaveCount(10);
  await notice.getByRole('button', { name: 'Copy codes', exact: true }).click();
  await expect(notice.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text.split('\n')).toEqual(CODES);
  await expect(notice.getByRole('button', { name: 'Copy codes', exact: true })).toBeVisible({ timeout: 10_000 });
});

for (const how of ['the page has no clipboard', 'the clipboard refuses the text'] as const) {
  test(`api_003 when ${how}, neither Copy button says Copied`, async ({ page }) => {
    await page.addInitScript((mode) => {
      const value = mode === 'none' ? undefined : { writeText: () => Promise.reject(new DOMException('refused', 'NotAllowedError')), readText: () => Promise.resolve('') };
      Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
    }, how === 'the page has no clipboard' ? 'none' : 'refused');
    await signIn(page);
    await showRecoveryCodes(page);
    const notice = page.locator('.notice.warn', { hasText: 'Save these recovery codes now.' });
    await notice.getByRole('button', { name: 'Copy codes', exact: true }).click();
    await settle(page);
    await expect(page.getByRole('button', { name: 'Copied' })).toHaveCount(0);
    // The codes stay on the page to copy by hand.
    await expect(notice.locator('ul.codes li')).toHaveCount(10);

    const name = uniq('ux-noclip');
    try {
      await page.goto('/#/settings?tab=tokens');
      await createTokenInPage(page, name);
      const token = page.locator('.new-token');
      await token.getByRole('button', { name: 'Copy', exact: true }).click();
      await settle(page);
      await expect(page.getByRole('button', { name: 'Copied' })).toHaveCount(0);
      await expect(token.locator('code.token')).toContainText('tt_');
    } finally {
      await dropTokens(page, name);
    }
  });
}
