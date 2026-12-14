// REQ: UPS-004 (ADR-281, T54.3) — the "Suggested upstreams" tab of the Upstream servers card, in the browser with the API answered by
// the test (as list-presets.spec.ts does): what each role sees, the preview of a choice against what is stored, and the calls a save
// makes (each upstream, then the group, every one with `If-Match`). The catalog is the test's own: nothing here counts its sets or
// providers.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { failOnPageErrors } from './page-errors';

failOnPageErrors(test);

type Def = Record<string, unknown>;
type Put = { path: string; ifMatch: string | undefined; body: unknown };

const CATALOG = {
  sets: [
    {
      id: 'alpha-beta-tls', title: 'Alpha and Beta (over TLS)', installerChoice: 1, strategy: 'fastest',
      entries: [
        { name: 'alpha', url: 'tls://192.0.2.1:853', tls_server_name: 'alpha.example' },
        { name: 'beta', url: 'tls://192.0.2.2:853', tls_server_name: 'beta.example' },
      ],
    },
    { id: 'gamma-plain', title: 'Gamma alone (plain)', installerChoice: 2, strategy: 'failover', entries: [{ name: 'gamma', url: 'udp://192.0.2.3' }] },
  ],
  providers: [
    {
      id: 'delta', name: 'Delta DNS', homepage: 'https://delta.example/', filtering: 'none', dnssec: true, ecs: false,
      protocols: [
        { protocol: 'tls', entries: [{ name: 'delta-tls-1', url: 'tls://192.0.2.4', tls_server_name: 'delta.example' }] },
        { protocol: 'https', entries: [{ name: 'delta-https-1', url: 'https://delta.example/dns-query' }] },
        { protocol: 'udp', entries: [{ name: 'delta-udp-1', url: 'udp://192.0.2.4' }] },
      ],
    },
    {
      id: 'epsilon', name: 'Epsilon Resolver', homepage: 'https://epsilon.example/', filtering: 'none', dnssec: false, ecs: false,
      protocols: [{ protocol: 'udp', entries: [{ name: 'epsilon-udp-1', url: 'udp://192.0.2.5' }, { name: 'epsilon-udp-2', url: 'udp://192.0.2.6' }] }],
    },
  ],
};

/** What the API holds, and what the page asked of it. */
type World = {
  role: 'viewer' | 'operator';
  authority: 'api' | 'gitops';
  version: number;
  upstreams: Record<string, Def>;
  groups: Record<string, Def>;
  puts: Put[];
  upstreamReads: number;
  /** An upstream whose save is refused (422). */
  refuse: string | null;
};
const world = (o: Partial<World> = {}): World => ({
  role: 'operator', authority: 'api', version: 7, upstreams: {}, groups: { default: { members: ['a', 'b'], strategy: 'failover' } }, puts: [], upstreamReads: 0, refuse: null, ...o,
});

const problem = (status: number, code: string, detail: string) => ({ status, json: { type: 'about:blank', title: detail, status, code, detail } });

async function serve(page: Page, w: World) {
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice('/api/v1'.length);
    const kind = new URL(req.url()).searchParams.get('kind');
    if (path === '/auth/status') {
      return route.fulfill({ json: { user: { username: 'someone', role: w.role }, authenticated: true, setupRequired: false, oidc: [], csrfToken: 'test' } });
    }
    if (path === '/cluster') return route.fulfill({ json: { authority: w.authority } });
    if (path === '/presets/upstreams') return route.fulfill({ json: CATALOG });
    // Any read that carries the version as its ETag.
    if (path === '/rules') return route.fulfill({ json: { items: [] }, headers: { etag: `"${w.version}"` } });
    if (path === '/config/entries') {
      const of = kind === 'upstream' ? w.upstreams : kind === 'upstream_group' ? w.groups : {};
      return route.fulfill({ json: { items: Object.entries(of).map(([name, definition]) => ({ kind, name, source: 'added', definition })) } });
    }
    if (path === '/upstreams' && req.method() === 'GET') {
      w.upstreamReads++;
      return route.fulfill({ json: { items: [] } });
    }
    const put = /^\/(upstreams|upstream-groups)\/([^/]+)$/.exec(path);
    if (put && req.method() === 'PUT') {
      const name = decodeURIComponent(put[2]);
      const ifMatch = req.headers()['if-match'];
      w.puts.push({ path, ifMatch, body: req.postDataJSON() });
      // What the server does: a write on a version that is not the current one is refused and stores nothing.
      if (ifMatch !== `"${w.version}"`) return route.fulfill(problem(412, 'version_conflict', `the configuration is at version ${w.version}, not ${ifMatch}`));
      if (name === w.refuse) return route.fulfill(problem(422, 'invalid_config', `${name}: the address is refused`));
      (put[1] === 'upstreams' ? w.upstreams : w.groups)[name] = req.postDataJSON();
      w.version++;
      return route.fulfill({ json: { applied: true, configVersion: w.version, warnings: [] } });
    }
    return route.fulfill({ json: { items: [] } });
  });
}

async function openTab(page: Page): Promise<Locator> {
  await page.goto('/#/upstreams');
  const editor = page.getByTestId('editor-upstream');
  await editor.getByTestId('tab-suggested').click();
  const panel = editor.getByTestId('tabpanel-suggested');
  await expect(panel.getByTestId('suggested-set').first()).toBeVisible();
  return panel;
}

const choose = (panel: Locator, card: 'suggested-set' | 'suggested-provider', text: string) =>
  panel.getByTestId(card).filter({ hasText: text }).getByRole('button', { name: 'Choose' }).click();
const row = (page: Page, name: string) => page.getByTestId('suggested-row').filter({ has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) });
const addButton = (page: Page) => page.getByRole('dialog').getByRole('button', { name: 'Add', exact: true });

for (const scenario of ['viewer', 'gitops'] as const) {
  test(`ups_004 suggested upstreams: ${scenario} sees the choices and no buttons`, async ({ page }) => {
    await serve(page, world(scenario === 'viewer' ? { role: 'viewer' } : { authority: 'gitops' }));
    const panel = await openTab(page);
    await expect(panel.getByTestId('suggested-set')).toHaveCount(CATALOG.sets.length);
    await expect(panel.getByText('Alpha and Beta (over TLS)', { exact: true })).toBeVisible();
    await expect(panel.getByTestId('suggested-own')).toContainText('Your own server');
    await expect(panel.getByTestId('suggested-provider')).toHaveCount(CATALOG.providers.length);
    await expect(panel.getByText('Delta DNS', { exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Choose' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Add', exact: true })).toHaveCount(0);
  });
}

test('ups_004 choosing a set previews its exact entries and the group, and saving calls each upstream then the group with If-Match', async ({ page }) => {
  const w = world({ groups: { default: { members: ['a', 'b'], strategy: 'failover', backup: ['keep'], parallel_fanout: 3, node_only: false } } });
  await serve(page, w);
  const panel = await openTab(page);
  await choose(panel, 'suggested-set', 'Alpha and Beta');
  const dialog = page.getByRole('dialog', { name: 'Alpha and Beta (over TLS)' });
  await expect(dialog).toBeVisible();
  // The exact entries, as the catalog gives them, and the group as it would be.
  await expect(page.getByTestId('suggested-row')).toHaveCount(2);
  await expect(row(page, 'alpha')).toContainText('tls://192.0.2.1:853');
  await expect(row(page, 'alpha')).toContainText('alpha.example');
  await expect(row(page, 'alpha').getByTestId('suggested-chip')).toHaveText('New');
  await expect(row(page, 'beta').getByTestId('suggested-chip')).toHaveText('New');
  await expect(dialog.getByRole('radio', { name: 'Add to the members of default' })).toBeChecked();
  await expect(page.getByTestId('suggested-group')).toHaveText('default failover: a, b, alpha, beta');
  await expect(dialog.getByRole('group', { name: 'Use them in' })).toBeVisible();
  expect(w.puts).toEqual([]);

  const listed = w.upstreamReads;
  await addButton(page).click();
  await expect(page.getByTestId('suggested-saved')).toHaveText('Saved: alpha, beta, the group default.');
  // Each call is made on the version the answer before it gave; the group keeps its other keys, and no name travels in a body.
  expect(w.puts).toEqual([
    { path: '/upstreams/alpha', ifMatch: '"7"', body: { url: 'tls://192.0.2.1:853', tls_server_name: 'alpha.example' } },
    { path: '/upstreams/beta', ifMatch: '"8"', body: { url: 'tls://192.0.2.2:853', tls_server_name: 'beta.example' } },
    { path: '/upstream-groups/default', ifMatch: '"9"', body: { members: ['a', 'b', 'alpha', 'beta'], strategy: 'failover', backup: ['keep'], parallel_fanout: 3, node_only: false } },
  ]);
  // The page reads its servers again, the preview now reads from what is stored, and there is nothing left to add.
  expect(w.upstreamReads).toBeGreaterThan(listed);
  await expect(row(page, 'alpha').getByTestId('suggested-chip')).toHaveText('Already there');
  await expect(addButton(page)).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('ups_004 a failure after the first upstream names what was saved, and adding again sends only the rest', async ({ page }) => {
  const w = world({ refuse: 'beta' });
  await serve(page, w);
  const panel = await openTab(page);
  await choose(panel, 'suggested-set', 'Alpha and Beta');
  await addButton(page).click();
  await expect(page.getByTestId('suggested-partial')).toHaveText('Saved: alpha. Not saved: beta, the group default.');
  await expect(page.getByRole('alert')).toContainText('beta: the address is refused');
  expect(w.puts.map((p) => p.path)).toEqual(['/upstreams/alpha', '/upstreams/beta']);
  // Nothing was rolled back, and nothing was written on the group.
  expect(Object.keys(w.upstreams)).toEqual(['alpha']);
  expect(w.groups.default.members).toEqual(['a', 'b']);
  // Read again, the saved one is already there; the other is still to add.
  await expect(row(page, 'alpha').getByTestId('suggested-chip')).toHaveText('Already there');
  await expect(row(page, 'beta').getByTestId('suggested-chip')).toHaveText('New');
  w.refuse = null;
  w.puts.length = 0;
  await addButton(page).click();
  await expect(page.getByTestId('suggested-saved')).toHaveText('Saved: beta, the group default.');
  expect(w.puts.map((p) => `${p.path} ${p.ifMatch}`)).toEqual(['/upstreams/beta "8"', '/upstream-groups/default "9"']);
  expect(w.groups.default.members).toEqual(['a', 'b', 'alpha', 'beta']);
});

test('ups_004 a configuration that moved since the preview is refused on the first write and nothing is stored', async ({ page }) => {
  const w = world();
  await serve(page, w);
  const panel = await openTab(page);
  await choose(panel, 'suggested-set', 'Alpha and Beta');
  await expect(row(page, 'alpha')).toBeVisible();
  w.version = 12;
  await addButton(page).click();
  await expect(page.getByTestId('suggested-partial')).toHaveText('Not saved: alpha, beta, the group default.');
  await expect(page.getByRole('alert')).toContainText('the configuration is at version 12');
  expect(w.puts).toEqual([{ path: '/upstreams/alpha', ifMatch: '"7"', body: { url: 'tls://192.0.2.1:853', tls_server_name: 'alpha.example' } }]);
  expect(w.upstreams).toEqual({});
  // The preview was read again, so the next try is made on the version now current.
  w.puts.length = 0;
  await addButton(page).click();
  await expect(page.getByTestId('suggested-saved')).toHaveText('Saved: alpha, beta, the group default.');
  expect(w.puts.map((p) => p.ifMatch)).toEqual(['"12"', '"13"', '"14"']);
});

test('ups_004 a server that is already there, under any name and with its default port written or not, is left alone', async ({ page }) => {
  // `main-one` is alpha's address without the port and with the TLS name in capitals; `gamma` is stored with the port written.
  const w = world({
    upstreams: {
      'main-one': { url: 'tls://192.0.2.1', tls_server_name: 'ALPHA.example' },
      beta: { url: 'tls://192.0.2.2:853', tls_server_name: 'beta.example' },
      gamma: { url: 'udp://192.0.2.3:53' },
      // The same address, but another TLS name: not the same server.
      other: { url: 'tls://192.0.2.9', tls_server_name: 'other.example' },
    },
  });
  await serve(page, w);
  const panel = await openTab(page);
  await choose(panel, 'suggested-set', 'Alpha and Beta');
  await expect(row(page, 'main-one').getByTestId('suggested-chip')).toHaveText('Already there');
  await expect(row(page, 'beta').getByTestId('suggested-chip')).toHaveText('Already there');
  // The group takes the name that is stored, and only the group is written.
  await expect(page.getByTestId('suggested-group')).toHaveText('default failover: a, b, main-one, beta');
  await addButton(page).click();
  await expect(page.getByTestId('suggested-saved')).toHaveText('Saved: the group default.');
  expect(w.puts.map((p) => `${p.path} ${p.ifMatch}`)).toEqual(['/upstream-groups/default "7"']);
  expect(w.groups.default.members).toEqual(['a', 'b', 'main-one', 'beta']);
  await page.keyboard.press('Escape');
  await choose(panel, 'suggested-set', 'Gamma alone');
  await expect(row(page, 'gamma').getByTestId('suggested-chip')).toHaveText('Already there');
});

test('ups_004 a server of the same name with another address is shown as changed, old and new, and saving replaces it', async ({ page }) => {
  const w = world({ upstreams: { alpha: { url: 'tls://198.51.100.1', tls_server_name: 'old.example' } } });
  await serve(page, w);
  const panel = await openTab(page);
  await choose(panel, 'suggested-set', 'Alpha and Beta');
  await expect(row(page, 'alpha').getByTestId('suggested-chip')).toHaveText('Changes alpha');
  await expect(row(page, 'alpha').getByTestId('suggested-old')).toHaveText('tls://198.51.100.1 (old.example)');
  await expect(row(page, 'alpha')).toContainText('tls://192.0.2.1:853');
  await expect(row(page, 'beta').getByTestId('suggested-chip')).toHaveText('New');
  await addButton(page).click();
  await expect(page.getByTestId('suggested-saved')).toHaveText('Saved: alpha, beta, the group default.');
  expect(w.upstreams.alpha).toEqual({ url: 'tls://192.0.2.1:853', tls_server_name: 'alpha.example' });
});

test('ups_004 a parallel group that would have too few members, and a backup that would be a member, block Add and say why', async ({ page }) => {
  const w = world({ groups: { default: { members: ['a', 'b'], strategy: 'parallel', parallel_fanout: 3, backup: ['alpha'] } } });
  await serve(page, w);
  const panel = await openTab(page);
  // Gamma alone replaces the two members: one member is fewer than the fanout of 3.
  await choose(panel, 'suggested-set', 'Gamma alone');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: 'Replace the members of default' }).check();
  await expect(page.getByTestId('suggested-blocked')).toHaveText('The group default has strategy parallel and asks 3 members at once, but would be left with 1.');
  await expect(addButton(page)).toBeDisabled();
  // Added to the two members it is enough.
  await dialog.getByRole('radio', { name: 'Add to the members of default' }).check();
  await expect(page.getByTestId('suggested-blocked')).toHaveCount(0);
  await expect(addButton(page)).toBeEnabled();
  await page.keyboard.press('Escape');
  // Alpha is a backup of the group, so it cannot be a member too; with no group the servers can still be saved.
  await choose(panel, 'suggested-set', 'Alpha and Beta');
  await expect(page.getByTestId('suggested-blocked')).toHaveText('A backup of the group default cannot also be a member: alpha.');
  await expect(addButton(page)).toBeDisabled();
  await dialog.getByRole('radio', { name: 'No group' }).check();
  await expect(page.getByTestId('suggested-blocked')).toHaveCount(0);
  await expect(page.getByTestId('suggested-group')).toHaveCount(0);
  await addButton(page).click();
  await expect(page.getByTestId('suggested-saved')).toHaveText('Saved: alpha, beta.');
  expect(w.puts.map((p) => p.path)).toEqual(['/upstreams/alpha', '/upstreams/beta']);
  expect(w.groups.default.members).toEqual(['a', 'b']);
});

test('ups_004 with no default group the choice is to create it, with the strategy of the set', async ({ page }) => {
  const w = world({ groups: {} });
  await serve(page, w);
  const panel = await openTab(page);
  await choose(panel, 'suggested-set', 'Alpha and Beta');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio', { name: 'Create the group default' })).toBeChecked();
  await expect(dialog.getByRole('radio', { name: /Add to the members/ })).toHaveCount(0);
  await expect(page.getByTestId('suggested-group')).toHaveText('default fastest: alpha, beta');
  await addButton(page).click();
  await expect(page.getByTestId('suggested-saved')).toHaveText('Saved: alpha, beta, the group default.');
  expect(w.puts.at(-1)).toEqual({ path: '/upstream-groups/default', ifMatch: '"9"', body: { members: ['alpha', 'beta'], strategy: 'fastest' } });
  // The group is there now: the same choice reads as adding to it.
  await expect(dialog.getByRole('radio', { name: 'Add to the members of default' })).toBeChecked();
});

test('ups_004 a provider offers the protocols it has, encrypted first, and plain DNS says it is not encrypted', async ({ page }) => {
  const w = world();
  await serve(page, w);
  const panel = await openTab(page);
  await choose(panel, 'suggested-provider', 'Delta DNS');
  const dialog = page.getByRole('dialog', { name: 'Delta DNS' });
  await expect(dialog.getByRole('radio', { name: 'DNS over TLS' })).toBeChecked();
  await expect(dialog.getByRole('radio', { name: 'DNS over HTTPS' })).toBeVisible();
  await expect(row(page, 'delta-tls-1')).toContainText('tls://192.0.2.4');
  await dialog.getByRole('radio', { name: 'Plain DNS (not encrypted)' }).check();
  await expect(page.getByTestId('suggested-row')).toHaveCount(1);
  await expect(row(page, 'delta-udp-1')).toContainText('udp://192.0.2.4');
  await expect(page.getByTestId('suggested-group')).toHaveText('default failover: a, b, delta-udp-1');
  await page.keyboard.press('Escape');
  // A provider with plain DNS alone starts there.
  await choose(panel, 'suggested-provider', 'Epsilon Resolver');
  const epsilon = page.getByRole('dialog', { name: 'Epsilon Resolver' });
  await expect(epsilon.getByRole('radio', { name: 'Plain DNS (not encrypted)' })).toBeChecked();
  await expect(page.getByTestId('suggested-row')).toHaveCount(2);
  await epsilon.getByRole('radio', { name: 'No group' }).check();
  await addButton(page).click();
  await expect(page.getByTestId('suggested-saved')).toHaveText('Saved: epsilon-udp-1, epsilon-udp-2.');
});

test('ups_004 "Your own server" opens the form for one server', async ({ page }) => {
  await serve(page, world());
  const panel = await openTab(page);
  await panel.getByTestId('suggested-own').getByRole('button', { name: 'Add' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add upstream' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('');
});
