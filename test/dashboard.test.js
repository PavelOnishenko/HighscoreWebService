import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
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


test('CSV download uses exactly the rendered table cells in order', async () => {
  const response = await createDashboardHandler({ queryEvents: async () => [] })(request('?date=2026-08-04'));
  const script = response.body.match(/<script>([\s\S]*?)<\/script>/)[1];
  const hash = createHash('sha256').update(script).digest('base64');
  assert.ok(response.headers['Content-Security-Policy'].includes(`'sha256-${hash}'`));
  let clickHandler, blob, download, revoked;
  const rows = [
    ['id', 'event_name', 'properties'],
    ['2', 'comma, quote " and\nnewline', '{\n  "x": "<value>"\n}'],
    ['1', '', '{}']
  ];
  const table = { dataset: { date: '2026-08-04' }, querySelectorAll: () => rows.map(cells => ({ querySelectorAll: () => cells.map(textContent => ({ textContent })) })) };
  const link = { click() { download = { href: this.href, name: this.download }; } };
  const document = { getElementById: id => id === 'export-csv' ? { addEventListener: (_, handler) => { clickHandler = handler; } } : id === 'events-table' ? table : null, createElement: () => link };
  const URL = { createObjectURL: value => { blob = value; return 'blob:test'; }, revokeObjectURL: value => { revoked = value; } };
  vm.runInNewContext(script, { document, URL, Blob, setTimeout: callback => callback() });
  clickHandler();
  assert.deepEqual(download, { href: 'blob:test', name: 'analytics-2026-08-04.csv' });
  assert.equal(revoked, 'blob:test');
  assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer()).slice(0, 3)), [0xef, 0xbb, 0xbf]);
  assert.equal(await blob.text(), '"id","event_name","properties"\r\n"2","comma, quote "" and\nnewline","{\n  ""x"": ""<value>""\n}"\r\n"1","","{}"');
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
  const columns = Array.from(page.body.matchAll(/<th>([a-z_]+)<\/th>/g), match => match[1]);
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
