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
