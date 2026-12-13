// REQ: UPS-013, API-004 (ADR-264, T44.2) — a group lists backup upstreams in the web UI: the form of an upstream group has a Backup
// upstreams field next to its members. It offers upstreams that are not members, sends them in the order they were ticked and sends no
// key while none is ticked, and the form shows the server's refusal of a backup like any other. The test server is the real one; a
// refusal it would not give is a route's. Expects the admin 1-ui.spec.ts leaves; run alone, the first `beforeAll` makes it (as
// 17-settings-ux.spec.ts does). What the file makes it removes again.
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { failOnPageErrors } from './page-errors';

failOnPageErrors(test);
test.use({ viewport: { width: 1280, height: 900 } });

const UI = resolve(import.meta.dirname, '../..');
const ADMIN = { user: 'admin', pass: 'correct horse battery' };

/** What the file makes: two upstreams that are no member of any group, and the groups its tests save. */
const SPARE = ['spare-a', 'spare-b'];
const GROUPS = ['fresh', 'edit'];
const FIELD_HELP = 'Asked in the order you tick them, and only while every regular member is benched.';

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Username', { exact: true }).fill(ADMIN.user);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.pass);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' }).first()).toBeVisible({ timeout: 30_000 });
}

const csrfOf = async (page: Page) => (await (await page.request.get('/api/v1/auth/status')).json()).csrfToken as string;
async function put(page: Page, path: string, name: string, data: Record<string, unknown>) {
  const res = await page.request.put(`/api/v1/${path}/${name}`, { headers: { 'x-csrf-token': await csrfOf(page) }, data });
  expect(res.status(), await res.text()).toBe(200);
}
async function drop(page: Page, path: string, name: string) {
  await page.request.delete(`/api/v1/${path}/${name}`, { headers: { 'x-csrf-token': await csrfOf(page) } });
}
const definition = async (page: Page, name: string) =>
  ((await (await page.request.get('/api/v1/config/entries?kind=upstream_group')).json()).items as { name: string; definition: Record<string, unknown> | null }[]).find((e) => e.name === name)?.definition;

/** A page of its own, signed in as the admin (made first when the server has none yet). */
async function admin(browser: Browser) {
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
  } else {
    await signIn(page);
  }
  return { context, page };
}

async function clean(page: Page) {
  for (const g of GROUPS) await drop(page, 'upstream-groups', g);
  for (const u of SPARE) await drop(page, 'upstreams', u);
}

test.beforeAll(async ({ browser }) => {
  const { context, page } = await admin(browser);
  await clean(page);
  for (const u of SPARE) await put(page, 'upstreams', u, { url: 'udp://127.0.0.1:9' });
  await context.close();
});

test.afterAll(async ({ browser }) => {
  const { context, page } = await admin(browser);
  await clean(page);
  await context.close();
});

/** The form that adds an upstream group, open on the Upstreams page. */
async function addForm(page: Page, query = '') {
  await page.goto(`/${query}#/upstreams`);
  await page.getByTestId('editor-upstream_group').getByRole('button', { name: 'Add upstream group' }).click();
  return page.getByRole('dialog', { name: 'Add upstream group' });
}
const members = (form: Locator) => form.getByRole('group', { name: 'Upstreams', exact: true });
const backups = (form: Locator) => form.getByRole('group', { name: 'Backup upstreams', exact: true });
const entry = (page: Page, name: string) =>
  page.getByTestId('editor-upstream_group').getByTestId('entry-row').filter({ has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) });

/** The bodies of the PUTs to an upstream group the page sends (the request still goes on). */
async function watchPuts(page: Page) {
  const sent: Record<string, unknown>[] = [];
  await page.route(
    (url) => url.pathname.startsWith('/api/v1/upstream-groups/'),
    (route) => {
      if (route.request().method() === 'PUT') sent.push(route.request().postDataJSON());
      return route.continue();
    },
  );
  return sent;
}

test('ups_013 the group form has a Backup upstreams field after the members: empty, with a line about the order', async ({ page }) => {
  await signIn(page);
  const form = await addForm(page);
  const field = backups(form);
  await expect(field.getByRole('checkbox', { name: 'spare-a' })).toBeVisible();
  await expect(field.getByRole('checkbox', { checked: true })).toHaveCount(0);
  expect(await form.getByRole('group').evaluateAll((l) => l.map((e) => e.getAttribute('aria-label')))).toEqual(['Upstreams', 'Backup upstreams']);
  await expect(form.getByText(FIELD_HELP)).toBeVisible();
});

test('ups_013 the Backup upstreams field offers upstreams that are not members of the group', async ({ page }) => {
  await signIn(page);
  const form = await addForm(page);
  const names = async (field: Locator) => (await field.getByRole('checkbox').evaluateAll((l) => l.map((e) => e.parentElement?.textContent?.trim() ?? ''))).sort();
  await expect(backups(form).getByRole('checkbox', { name: 'nowhere' })).toBeVisible();
  // With no member ticked, the same upstreams are offered in both fields.
  const all = await names(members(form));
  expect(all).toEqual(expect.arrayContaining(['nowhere', 'router', 'spare-a', 'spare-b']));
  expect(await names(backups(form))).toEqual(all);
  // Ticking a member takes it out of the offer, and unticking it brings it back.
  await members(form).getByRole('checkbox', { name: 'nowhere' }).check();
  await expect(backups(form).getByRole('checkbox', { name: 'nowhere' })).toHaveCount(0);
  expect(await names(backups(form))).toEqual(all.filter((n) => n !== 'nowhere'));
  await members(form).getByRole('checkbox', { name: 'nowhere' }).uncheck();
  await expect(backups(form).getByRole('checkbox', { name: 'nowhere' })).toBeVisible();
  expect(await names(backups(form))).toEqual(all);
});

test('ups_013 a group with no backup ticked sends no backup key, also after one was ticked and unticked', async ({ page }) => {
  await signIn(page);
  const sent = await watchPuts(page);
  const form = await addForm(page);
  await form.getByRole('textbox', { name: 'Name', exact: true }).fill('fresh');
  await members(form).getByRole('checkbox', { name: 'nowhere' }).check();
  await backups(form).getByRole('checkbox', { name: 'spare-a' }).check();
  await backups(form).getByRole('checkbox', { name: 'spare-a' }).uncheck();
  await form.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(page.getByTestId('entry-preview')).toBeVisible();
  expect(sent).toEqual([{ members: ['nowhere'] }]);
});

test('ups_013 the backups ticked are sent in the order they were ticked, and the saved group keeps that order', async ({ page }) => {
  await signIn(page);
  const sent = await watchPuts(page);
  const form = await addForm(page);
  try {
    await form.getByRole('textbox', { name: 'Name', exact: true }).fill('fresh');
    await members(form).getByRole('checkbox', { name: 'nowhere' }).check();
    await backups(form).getByRole('checkbox', { name: 'spare-b' }).check();
    await backups(form).getByRole('checkbox', { name: 'spare-a' }).check();
    await form.getByRole('button', { name: 'Check', exact: true }).click();
    await expect(page.getByTestId('entry-preview')).toBeVisible();
    expect(sent).toEqual([{ members: ['nowhere'], backup: ['spare-b', 'spare-a'] }]);
    await form.getByRole('button', { name: 'Apply' }).click();
    await expect(form).toHaveCount(0);
    expect((await definition(page, 'fresh'))?.backup).toEqual(['spare-b', 'spare-a']);
    // Opened again, the saved group has both ticked.
    await entry(page, 'fresh').getByRole('button', { name: 'Edit' }).click();
    const again = page.getByRole('dialog', { name: 'upstream group: fresh' });
    await expect(backups(again).getByRole('checkbox', { checked: true })).toHaveCount(2);
  } finally {
    await drop(page, 'upstream-groups', 'fresh');
  }
});

test("ups_013 the form shows the server's refusal of a backup, as it shows any other", async ({ page }) => {
  await signIn(page);
  const why = 'upstream_group[0].backup[0]: upstream `spare-a` has ecs = "client", which sends each client\'s subnet: it can\'t be a backup (use a fixed subnet or `strip`)';
  await page.route(
    (url) => url.pathname.startsWith('/api/v1/upstream-groups/'),
    (route) => route.fulfill({ status: 422, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Invalid configuration', status: 422, code: 'invalid_config', detail: why }) }),
  );
  const form = await addForm(page);
  await form.getByRole('textbox', { name: 'Name', exact: true }).fill('fresh');
  await members(form).getByRole('checkbox', { name: 'nowhere' }).check();
  await backups(form).getByRole('checkbox', { name: 'spare-a' }).check();
  await form.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText(why);
  // Nothing was checked: the form is still the draft, with its Check button.
  await expect(page.getByTestId('entry-preview')).toHaveCount(0);
  await expect(form.getByRole('button', { name: 'Check', exact: true })).toBeVisible();
});

test('ups_013 a backup that is also a member is refused by the server, and the form names the backup', async ({ page }) => {
  await signIn(page);
  const form = await addForm(page);
  await form.getByRole('textbox', { name: 'Name', exact: true }).fill('fresh');
  await backups(form).getByRole('checkbox', { name: 'spare-a' }).check();
  // Made a member after it was chosen: it stays in the list, ticked, so it can be unticked.
  await members(form).getByRole('checkbox', { name: 'spare-a' }).check();
  await expect(backups(form).getByRole('checkbox', { name: 'spare-a' })).toBeChecked();
  await form.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText(/upstream_group\[\d+\]\.backup\[0\]: upstream `spare-a` is already a member of this group/);
});

test('ups_013 unticking every backup of a saved group stores it without the key', async ({ page }) => {
  await signIn(page);
  await put(page, 'upstream-groups', 'edit', { members: ['nowhere'], backup: ['spare-a', 'spare-b'] });
  const sent = await watchPuts(page);
  try {
    await page.goto('/#/upstreams');
    await entry(page, 'edit').getByRole('button', { name: 'Edit' }).click();
    const form = page.getByRole('dialog', { name: 'upstream group: edit' });
    await expect(backups(form).getByRole('checkbox', { checked: true })).toHaveCount(2);
    await backups(form).getByRole('checkbox', { name: 'spare-a' }).uncheck();
    await backups(form).getByRole('checkbox', { name: 'spare-b' }).uncheck();
    await form.getByRole('button', { name: 'Check', exact: true }).click();
    await expect(page.getByTestId('entry-preview')).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('backup');
    await form.getByRole('button', { name: 'Apply' }).click();
    await expect(form).toHaveCount(0);
    expect(await definition(page, 'edit')).not.toHaveProperty('backup');
  } finally {
    await drop(page, 'upstream-groups', 'edit');
  }
});
