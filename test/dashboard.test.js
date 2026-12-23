import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { createDashboardHandler, dashboardQuery, deleteEvents, readEvents } from '../src/functions/dashboard.js';

const now = () => new Date('2026-08-04T23:59:00Z');
const request = query => ({ url: `https://example.com/api/dashboard${query}` });

test('uses UTC date bounds and a parameterized query', async () => {
  let query;
  const handler = createDashboardHandler({ getCurrentDate: now, queryEvents: (start, end) => readEvents(start, end, { query: async (text, values) => { query = { text, values }; return { rows: [] }; } }) });
  const response = await handler(request(''));
  assert.equal(response.status, 200);
  assert.deepEqual(query.values, ['2026-08-04T00:00:00.000Z', '2026-08-05T00:00:00.000Z']);
  assert.equal(query.text, dashboardQuery);
  assert.match(query.text, /ORDER BY events\.occurred_at DESC, id DESC\s+LIMIT 5001/);
  assert.match(response.body, /value="2026-08-04"/);
  assert.equal(response.headers['Cache-Control'], 'no-store, max-age=0');
  assert.equal(response.headers['Referrer-Policy'], 'no-referrer');
});

test('validates dates and duplicate inputs before querying', async () => {
  const handler = createDashboardHandler({ queryEvents: () => { throw new Error('must not query'); } });
  for (const query of ['?date=2026-02-30', '?date=2026-1-01', '?date=', '?date=2026-01-01&date=2026-01-02', '?date=9999-12-31', '?code=a&code=b', '?date=2026-01-01%27'])
    assert.equal((await handler(request(query))).status, 400, query);
});

test('escapes row data, JSON and function key while preserving the key in the form', async () => {
  const handler = createDashboardHandler({ queryEvents: async () => [{ id: 1, event_name: '<script>alert(1)</script>', properties: { x: '"<img src=x onerror=alert(1)>' } }] });
  const response = await handler(request('?date=2026-08-04&code=%22%3E%3Cscript%3E'));
  assert.match(response.body, /name="code" value="&quot;&gt;&lt;script&gt;"/);
  assert.match(response.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(response.body, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(response.body, /<script>alert|<img/);
  assert.match(response.body, /Events found: 1/);
});

test('indicates truncation only when more than 5000 rows match', async () => {
  for (const count of [5000, 5001]) {
    const handler = createDashboardHandler({ queryEvents: async () => Array.from({ length: count }, (_, id) => ({ id, properties: {} })) });
    const response = await handler(request('?date=2026-08-04'));
    assert.equal((response.body.match(/<tr>/g) ?? []).length, 5001);
    assert.equal(response.body.includes('Limit exceeded'), count === 5001);
  }
});

test('database failures do not expose errors or connection strings', async () => {
  const handler = createDashboardHandler({ queryEvents: async () => { throw new Error('postgres://secret'); } });
  const response = await handler(request('?date=2026-08-04'));
  assert.equal(response.status, 500);
  assert.equal(response.body, 'Unable to load analytics.');
});


const deleteRequest = (fields, site = 'same-origin') => new Request(request('?date=2026-08-04&code=dashboard%2Bkey').url, {
  method: 'POST',
  headers: { 'Sec-Fetch-Site': site },
  body: new URLSearchParams(fields)
});

test('deletes with one allowlisted equality and refreshes the chosen date', async () => {
  const queries = [];
  const value = "player's first round";
  const database = { query: async (sql, values) => { queries.push({ sql, values }); return { rowCount: 2 }; } };
  const handler = createDashboardHandler({ queryEvents: async () => [], deleteMatchingEvents: (column, input) => deleteEvents(column, input, database) });
  const response = await handler(deleteRequest({ column: 'event_name', value }));
  assert.equal(response.status, 303);
  assert.equal(response.headers.Location, '/api/dashboard?date=2026-08-04&code=dashboard%2Bkey&deleted=2');
  assert.deepEqual(queries, [{ sql: 'DELETE FROM public.analytics_events WHERE "event_name" = $1', values: [value] }]);

  const page = await handler({ url: `https://example.com${response.headers.Location}` });
  assert.match(page.body, /Events deleted: 2/);
  assert.match(page.body, /method="post" action="\?date=2026-08-04&amp;code=dashboard%2Bkey"/);
  const options = Array.from(page.body.matchAll(/<option value="([a-z_]+)">/g), match => match[1]);
  const columns = Array.from(page.body.matchAll(/<button class="sort">([a-z_]+)<\/button>/g), match => match[1]);
  assert.deepEqual(options, columns);
  assert.equal(queries.length, 1);
});

test('rejects cross-origin, unknown-field, missing-value and duplicate-field deletion requests', async () => {
  const handler = createDashboardHandler({ deleteMatchingEvents: () => assert.fail('must not delete') });
  const validFields = { column: 'event_name', value: 'start' };
  assert.equal((await handler(deleteRequest(validFields, 'cross-site'))).status, 403);
  assert.equal((await handler(deleteRequest(validFields, 'same-site'))).status, 403);
  for (const fields of [{ column: 'unknown', value: 'start' }, { column: 'event_name' }, [['column', 'id'], ['column', 'event_name'], ['value', 'start']]])
    assert.equal((await handler(deleteRequest(fields))).status, 400);
});

test('handles invalid typed values', async () => {
  const handler = createDashboardHandler({ deleteMatchingEvents: async () => { throw Object.assign(new Error('driver details'), { code: '22P02' }); } });
  const invalid = await handler(deleteRequest({ column: 'id', value: 'abc' }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body, 'Invalid value for the selected field.');
});

test('logs safe diagnostics and shows them only in the development environment', async () => {
  const previous = process.env.AZURE_FUNCTIONS_ENVIRONMENT;
  const secret = 'postgres://user:password@host/db?token=access-key <script>secret</script>';
  const cases = [
    [{ code: 'ETIMEDOUT' }, 'Database connection timed out.'],
    [new Error('timeout exceeded when trying to connect'), 'Database connection timed out.'],
    [{ cause: { code: 'ECONNREFUSED' } }, 'Database network or connection error.'],
    [{ code: '08006' }, 'Database network or connection error.'],
    [{ code: '28P01' }, 'Database authentication error.'],
    [{ code: '42501' }, 'Database permission denied.'],
    [{ code: '42P01' }, 'Database SQL query error.'],
    [{ code: 'ERR_INVALID_URL' }, 'Database configuration error.'],
    [{ code: secret }, 'Database error (cause unavailable).']
  ];
  try {
    for (const [failure, expected] of cases) {
      failure.message ??= secret;
      failure.detail = secret;
      failure.stack = secret;
      const logs = [];
      const handler = createDashboardHandler({ queryEvents: async () => { throw failure; } });
      for (const environment of ['Development', 'Production', undefined]) {
        if (environment === undefined) delete process.env.AZURE_FUNCTIONS_ENVIRONMENT;
        else process.env.AZURE_FUNCTIONS_ENVIRONMENT = environment;
        const response = await handler(request('?date=2026-08-04&code=access-key'), { error: (...args) => logs.push(args) });
        assert.equal(response.status, 500);
        if (environment === 'Development') {
          assert.match(response.body, /<!doctype html>/);
          assert.ok(response.body.includes(expected));
        } else assert.equal(response.body, 'Unable to load analytics.');
        assert.ok(!response.body.includes(secret));
        assert.ok(!response.body.includes('access-key'));
      }
      assert.deepEqual(logs, Array.from({ length: 3 }, () => [`analyticsDashboard: ${expected}`]));
      assert.ok(!JSON.stringify(logs).includes(secret));
    }
  } finally {
    if (previous === undefined) delete process.env.AZURE_FUNCTIONS_ENVIRONMENT;
    else process.env.AZURE_FUNCTIONS_ENVIRONMENT = previous;
  }
});

test('reports missing reader configuration without exposing details', async () => {
  const previous = process.env.ANALYTICS_READ_DATABASE_URL;
  delete process.env.ANALYTICS_READ_DATABASE_URL;
  const logs = [];
  try {
    const response = await createDashboardHandler()(request('?date=2026-08-04'), { error: message => logs.push(message) });
    assert.equal(response.status, 500);
    assert.deepEqual(logs, ['analyticsDashboard: Database configuration error.']);
  } finally {
    if (previous === undefined) delete process.env.ANALYTICS_READ_DATABASE_URL;
    else process.env.ANALYTICS_READ_DATABASE_URL = previous;
  }
});

test('shares the configured reader pool for dashboard reads and deletes', async t => {
  const previous = process.env.ANALYTICS_READ_DATABASE_URL;
  const connectionString = 'postgresql://analytics_reader@localhost/analytics_test';
  process.env.ANALYTICS_READ_DATABASE_URL = connectionString;
  let canDelete = false;
  const query = t.mock.method(pg.Pool.prototype, 'query', async function (sql) {
    if (sql === dashboardQuery)
      return { rows: [] };
    assert.match(sql, /^DELETE /);
    if (!canDelete)
      throw Object.assign(new Error('private driver details'), { code: '42501' });
    return { rowCount: 1 };
  });

  try {
    const handler = createDashboardHandler();
    const date = request('?date=2026-08-04');
    const form = { column: 'id', value: '1' };
    const logs = [];
    const readerPage = await handler(date);
    assert.equal(readerPage.status, 200);
    assert.match(readerPage.body, /<form id="delete-events"/);
    const denied = await handler(deleteRequest(form), { error: message => logs.push(message) });
    assert.equal(denied.status, 403);
    assert.equal(denied.body, 'The dashboard database role needs DELETE permission.');
    assert.deepEqual(logs, ['analyticsDashboard delete: Database permission denied.']);

    canDelete = true;
    assert.equal((await handler(deleteRequest(form))).status, 303);
    const [read, deniedDelete, allowedDelete] = query.mock.calls;
    assert.equal(read.this.options.connectionString, connectionString);
    assert.equal(deniedDelete.this, read.this);
    assert.equal(allowedDelete.this, read.this);
  } finally {
    if (previous === undefined) delete process.env.ANALYTICS_READ_DATABASE_URL;
    else process.env.ANALYTICS_READ_DATABASE_URL = previous;
  }
});

test('inclusive UTC range survives deletion and rejects invalid endpoints before database access', async () => {
  const reads = [];
  let deletes = 0;
  const handler = createDashboardHandler({
    queryEvents: async (...args) => { reads.push(args); return []; },
    deleteMatchingEvents: async () => ++deletes
  });
  const url = request('?date=2024-02-28&to=2024-02-29&code=a%2Bb').url;
  const post = url => new Request(url, {
    method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' },
    body: new URLSearchParams({ column: 'id', value: '1' })
  });
  assert.equal((await handler({ url })).status, 200);
  assert.equal((await handler(post(url))).headers.Location,
    '/api/dashboard?date=2024-02-28&to=2024-02-29&code=a%2Bb&deleted=1');
  for (const end of ['', '2024-02-27', '2024-02-30', '9999-12-31', '2024-03-01&to=2024-03-02']) {
    const invalid = request('?date=2024-02-28&to=' + end);
    assert.equal((await handler(invalid)).status, 400);
    assert.equal((await handler(post(invalid.url))).status, 400);
  }
  assert.deepEqual(reads, [['2024-02-28T00:00:00.000Z', '2024-03-01T00:00:00.000Z']]);
  assert.equal(deletes, 1);
});

async function dashboardDom(events = [
    { id: '9007199254740993', event_name: 'Start', occurred_at: '2026-08-04T01:00:00.000002Z', properties: { x: '<value>' } },
    { id: '9007199254740992', event_name: 'end', occurred_at: '2026-08-04T01:00:00.000001Z', language: 'en', properties: {} },
    { id: '10', event_name: 'Start', occurred_at: '2026-08-03T01:00:00.000001Z', language: 'ru', properties: {} },
    { id: '2', event_name: 'comma, quote " and\nnewline', properties: {} }
  ]) {
  const response = await createDashboardHandler({ queryEvents: async () => events })(request('?date=2026-08-03&to=2026-08-04'));
  const { window } = new JSDOM(response.body, { runScripts: 'outside-only' });
  const { document } = window;
  const script = document.querySelector('script').textContent;
  const hash = createHash('sha256').update(script).digest('base64');
  assert.ok(response.headers['Content-Security-Policy'].includes(`'sha256-${hash}'`));
  const get = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  get('dialog').showModal = get('dialog').close = () => {};
  window.eval(script);
  const header = name => all('th').find(th => th.textContent === name);
  const sort = name => header(name).querySelector('.sort').click();
  function filter(name, op, first = '', last = '') {
    header(name).querySelector('.filter').click();
    get('#operator').value = op;
    get('#operator').onchange();
    get('#first').value = first;
    get('#last').value = last;
    get('#criteria .primary').click();
  }
  const ids = () => all('tbody tr').map(row => row.cells[0].textContent);
  return { window, get, all, sort, filter, ids };
}

test('both pagers navigate the filtered, sorted rows and synchronize page size', async () => {
  const events = Array.from({ length: 163 }, (_, i) => ({ id: String(163 - i) }));
  const { window, all, ids, sort, filter } = await dashboardDom(events);
  const [top, bottom] = all('.pagination');
  const go = (pager, action) => pager.querySelector(`[data-page="${action}"]`).click();
  const expectPage = (page, total, first, length) => {
    assert.deepEqual(all('.page-number').map(el => el.textContent), Array(2).fill(`Page ${page} of ${total}`));
    assert.equal(ids()[0], first);
    assert.equal(ids().length, length);
  };
  expectPage(1, 7, '163', 25);
  go(bottom, '5');
  expectPage(6, 7, '38', 25);
  go(top, '5');
  expectPage(7, 7, '13', 13);
  assert.ok(bottom.querySelector('[data-page="last"]').disabled);
  go(top, '-5');
  go(bottom, '-1');
  expectPage(1, 7, '163', 25);
  go(top, '1');
  expectPage(2, 7, '138', 25);
  go(bottom, 'first');
  go(top, 'last');
  expectPage(7, 7, '13', 13);
  const size = bottom.querySelector('select');
  size.value = '10';
  size.dispatchEvent(new window.Event('change'));
  assert.equal(top.querySelector('select').value, '10');
  expectPage(1, 17, '163', 10);
  go(top, 'last');
  sort('id');
  expectPage(1, 17, '1', 10);
  go(bottom, '1');
  filter('id', 'ge', '151');
  expectPage(1, 2, '151', 10);
  go(bottom, 'last');
  expectPage(2, 2, '161', 3);
  filter('id', 'gt', '163');
  expectPage(1, 1, undefined, 0);
  assert.ok(all('.pagination button').every(button => button.disabled));
  window.close();
});

test('sorts exact bigint IDs, text and microseconds, placing blanks last in either direction', async () => {
  const { sort, ids, get, all } = await dashboardDom();
  assert.equal(all('th .sort').length, all('th').length);
  assert.equal(all('th .filter').length, all('th').length);
  sort('id');
  assert.deepEqual(ids(), ['2', '10', '9007199254740992', '9007199254740993']);
  sort('id');
  assert.equal(ids()[0], '9007199254740993');
  sort('event_name');
  assert.equal(ids()[0], '2');
  sort('occurred_at');
  assert.deepEqual(ids(), ['10', '9007199254740992', '9007199254740993', '2']);
  sort('occurred_at');
  assert.equal(ids().at(-1), '2');
  get('#reset').click();
  assert.equal(ids()[0], '9007199254740993');
});

test('combines typed conditions, blank values, JSON search and multi-select', async () => {
  const { filter, ids, get } = await dashboardDom();
  filter('id', 'between', '10', '9007199254740993');
  assert.equal(ids().length, 3);
  filter('event_name', 'prefix', 'sT');
  assert.deepEqual(ids(), ['9007199254740993', '10']);
  filter('occurred_at', 'eq', '2026-08-04');
  assert.deepEqual(ids(), ['9007199254740993']);
  filter('properties', 'contains', '<VALUE>');
  assert.deepEqual(ids(), ['9007199254740993']);
  filter('language', 'filled');
  assert.deepEqual(ids(), []);
  get('#clear').click();
  assert.deepEqual(ids(), ['9007199254740993']);
  get('#reset').click();
  filter('language', 'empty');
  assert.deepEqual(ids(), ['9007199254740993', '2']);
  get('#reset').click();
  get('[aria-label="Filter language"]').click();
  get('#operator').value = 'in';
  get('#operator').onchange();
  get('[value="ru"]').click();
  get('[value="en"]').click();
  get('#criteria .primary').click();
  assert.deepEqual(ids(), ['9007199254740992', '10']);
});

test('JSON preview is plain text and individual expansion persists through sorting', async () => {
  const { window, get, all, sort } = await dashboardDom();
  const cell = get('.json');
  const preview = get('#preview');
  cell.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(preview.hidden, false);
  assert.equal(preview.textContent, '{\n  "x": "<value>"\n}');
  assert.equal(preview.children.length, 0);
  cell.click();
  assert.ok(preview.hidden);
  const expanded = () => all('.json[aria-expanded=true]').length;
  assert.equal(expanded(), 1);
  sort('id');
  assert.equal(get('.json[aria-expanded=true]'), cell);
  cell.click();
  assert.equal(expanded(), 0);
  get('#toggle').click();
  assert.equal(expanded(), 4);
  get('#toggle').click();
  assert.equal(expanded(), 0);
});

test('CSV exports visible sorted rows with clean headings, full JSON and escaped quotes', async () => {
  const { window, get, filter, sort } = await dashboardDom();
  let blob, download, revoked;
  window.Blob = Blob;
  window.URL.createObjectURL = value => { blob = value; return 'blob:test'; };
  window.URL.revokeObjectURL = url => { revoked = url; };
  window.HTMLAnchorElement.prototype.click = function () { download = this.download; };
  window.setTimeout = callback => callback();
  filter('language', 'empty');
  sort('id');
  get('#export-csv').click();
  assert.equal(download, 'analytics-2026-08-03_2026-08-04.csv');
  assert.equal(revoked, 'blob:test');
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer()).slice(0, 3)], [0xef, 0xbb, 0xbf]);
  const lines = (await blob.text()).split('\r\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^"id","event_name",.*"properties"$/);
  assert.ok(lines[1].startsWith('"2","comma, quote "" and\nnewline"'));
  assert.ok(lines[2].endsWith('"{\n  ""x"": ""<value>""\n}"'));
});
