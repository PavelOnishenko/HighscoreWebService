import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { createDashboardHandler, dashboardQuery, readEvents } from '../src/functions/dashboard.js';

const now = () => new Date('2026-08-04T23:59:00Z');
const request = query => ({ url: `https://example.com/api/dashboard${query}` });

test('uses UTC date bounds and a parameterized query', async () => {
  let query;
  const handler = createDashboardHandler({ getCurrentDate: now, queryEvents: (start, end) => readEvents(start, end, { query: async (text, values) => { query = { text, values }; return { rows: [] }; } }) });
  const response = await handler(request(''));
  assert.equal(response.status, 200);
  assert.deepEqual(query.values, ['2026-08-04T00:00:00.000Z', '2026-08-05T00:00:00.000Z']);
  assert.equal(query.text, dashboardQuery);
  assert.match(query.text, /ORDER BY occurred_at DESC, id DESC\s+LIMIT 5001/);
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
  const document = { getElementById: id => id === 'export-csv' ? { addEventListener: (_, handler) => { clickHandler = handler; } } : table, createElement: () => link };
  const URL = { createObjectURL: value => { blob = value; return 'blob:test'; }, revokeObjectURL: value => { revoked = value; } };
  vm.runInNewContext(script, { document, URL, Blob, setTimeout: callback => callback() });
  clickHandler();
  assert.deepEqual(download, { href: 'blob:test', name: 'analytics-2026-08-04.csv' });
  assert.equal(revoked, 'blob:test');
  assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer()).slice(0, 3)), [0xef, 0xbb, 0xbf]);
  assert.equal(await blob.text(), '"id","event_name","properties"\r\n"2","comma, quote "" and\nnewline","{\n  ""x"": ""<value>""\n}"\r\n"1","","{}"');
});
