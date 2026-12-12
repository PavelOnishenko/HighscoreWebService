import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventsHandler } from '../src/functions/events.js';
import { submitScore } from '../src/functions/scores.js';
import { insertAnalyticsEvent, insertAnalyticsEventSql } from '../src/analytics/postgresEventStore.js';

const browserOrigin = 'https://game.example';
const now = new Date('2026-08-04T12:00:00.000Z');

function validEvent(overrides = {}) {
  return {
    eventName: 'custom_launch_metric', occurredAt: '2026-08-04T11:59:00.000Z', sessionId: '92b62a2f-b4c9-4a38-9fdc-7b45c9ac4515',
    runId: '47fd990c-9ee6-457f-9ff2-0ae9b536e8b4', gameVersion: '1.4.0', platform: 'crazygames',
    deviceClass: 'desktop', language: 'en',
    properties: { anyName: 'any value', nested: { count: -12.5 }, flags: [true, null] }, ...overrides
  };
}

function request(body, { method = 'POST', origin = browserOrigin, contentType = 'application/json', rawBody } = {}) {
  const headers = new Headers();
  if (origin)
    headers.set('origin', origin);
  if (contentType)
    headers.set('content-type', contentType);
  return { method, headers, text: async () => rawBody ?? JSON.stringify(body) };
}

function context() {
  const messages = [];
  return { messages, info: message => messages.push(message), warn: message => messages.push(message), error: message => messages.push(message) };
}

function handler(insertEvent = async () => {}) {
  return createEventsHandler({ insertEvent, getCurrentDate: () => now, getTime: () => now.getTime() });
}

test('accepts and inserts arbitrary event names and JSON properties', async () => {
  let inserted;
  const response = await handler(event => { inserted = event; })(request(validEvent()), context());
  assert.equal(response.status, 204);
  assert.equal(response.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(inserted.eventName, 'custom_launch_metric');
  assert.deepEqual(inserted.properties, validEvent().properties);
});

test('accepts events with or without language and stores the corresponding SQL value', async t => {
  for (const [name, language, expected] of [['present', 'en-US', 'en-US'], ['omitted', undefined, null]]) {
    await t.test(name, async () => {
      let values;
      const insertEvent = event => insertAnalyticsEvent(event, { query: async (_sql, params) => { values = params; } });
      const response = await handler(insertEvent)(request(validEvent({ language })), context());
      assert.equal(response.status, 204);
      assert.equal(values[7], expected);
    });
  }
});

test('rejects malformed JSON and oversized input', async t => {
  await t.test('malformed JSON is 400', async () => {
    const response = await handler()(request(null, { rawBody: '{broken' }), context());
    assert.equal(response.status, 400);
    assert.deepEqual(response.jsonBody, { code: 'INVALID_JSON', message: 'Request body must be valid JSON.' });
  });
  await t.test('oversized request is 413', async () => {
    const response = await handler()(request(null, { rawBody: 'x'.repeat(8193) }), context());
    assert.equal(response.status, 413);
  });
  await t.test('oversized properties are 413', async () => {
    const response = await handler()(request(validEvent({ properties: { padding: 'x'.repeat(4097) } })), context());
    assert.equal(response.status, 413);
  });
});

test('rejects unknown envelope fields but accepts arbitrary property names', async t => {
  await t.test('unknown top-level field is 400', async () => {
    const response = await handler()(request({ ...validEvent(), email: 'private@example.com' }), context());
    assert.equal(response.status, 400);
  });
  await t.test('arbitrary property name is accepted', async () => {
    const response = await handler()(request(validEvent({ properties: { completelyNewParameter: { unrestricted: true } } })), context());
    assert.equal(response.status, 204);
  });
});

test('rejects invalid envelope values and non-object properties', async t => {
  const cases = [
    ['UUID', { sessionId: 'not-a-uuid' }, 400],
    ['non-v4 UUID', { sessionId: '92b62a2f-b4c9-1a38-9fdc-7b45c9ac4515' }, 400],
    ['invalid run UUID', { runId: 'not-a-uuid' }, 400],
    ['null run UUID', { runId: null }, 400],
    ['missing run UUID', { runId: undefined }, 400],
    ['old timestamp', { occurredAt: '2026-08-03T11:59:59.999Z' }, 400],
    ['future timestamp', { occurredAt: '2026-08-04T12:05:00.001Z' }, 400],
    ['missing device class', { deviceClass: undefined }, 400],
    ['invalid device class', { deviceClass: 'console' }, 400],
    ['null language', { language: null }, 400],
    ['invalid language', { language: 'not a locale' }, 400],
    ['empty language', { language: '' }, 400],
    ['non-string language', { language: 123 }, 400],
    ['language longer than database column', { language: 'abc-12345678-12345678' }, 400],
    ['array properties', { properties: [] }, 400],
    ['null properties', { properties: null }, 400]
  ];
  for (const [name, overrides, status] of cases)
    await t.test(name, async () => assert.equal((await handler()(request(validEvent(overrides)), context())).status, status));
});

test('database failure returns a safe 500 and logs no submitted or secret values', async () => {
  const requestMarker = 'private@example.com';
  const secretMarker = 'postgresql://user:secret@host/database';
  process.env.ANALYTICS_DATABASE_URL = secretMarker;
  const rejectedContext = context();
  await handler()(request({ ...validEvent(), email: requestMarker }), rejectedContext);
  const invocationContext = context();
  const response = await handler(async () => { throw new Error(`SQL failed for ${requestMarker} using ${secretMarker}`); })(request(validEvent()), invocationContext);
  assert.equal(response.status, 500);
  assert.deepEqual(response.jsonBody, { code: 'INTERNAL_ERROR', message: 'Unable to store event.' });
  assert.doesNotMatch(JSON.stringify([...rejectedContext.messages, ...invocationContext.messages]), /private@example\.com|postgresql:\/\//);
  delete process.env.ANALYTICS_DATABASE_URL;
});

test('uses a fixed parameterized insert statement', async () => {
  const maliciousVersion = "1.0.0'; DROP TABLE analytics_events; --";
  let query;
  await insertAnalyticsEvent({ ...validEvent({ gameVersion: maliciousVersion }), occurredAt: now }, { query: async (text, values) => { query = { text, values }; } });
  assert.equal(query.text, insertAnalyticsEventSql);
  assert.doesNotMatch(query.text, /DROP TABLE/);
  assert.equal(query.values[4], maliciousVersion);
  assert.equal(query.values.length, 9);
  assert.equal(query.values[6], validEvent().deviceClass);
  assert.equal(query.values[7], validEvent().language);
  assert.equal(query.values[8], JSON.stringify(validEvent().properties));
});

test('allows browser requests from any origin', async () => {
  const first = await handler()(request(null, { method: 'OPTIONS', contentType: null }), context());
  assert.equal(first.status, 204);
  assert.equal(first.headers['Access-Control-Allow-Origin'], '*');

  const second = await handler()(request(null, { method: 'OPTIONS', origin: 'https://other.example', contentType: null }), context());
  assert.equal(second.status, 204);
  assert.equal(second.headers['Access-Control-Allow-Origin'], '*');
});

test('allows leaderboard requests from any origin', async () => {
  const first = await submitScore(request(null, { method: 'OPTIONS', contentType: null }), context());
  const second = await submitScore(request(null, { method: 'OPTIONS', origin: 'https://other.example', contentType: null }), context());
  assert.equal(first.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(second.headers['Access-Control-Allow-Origin'], '*');
});
