import { app } from '@azure/functions';
import pg from 'pg';
import { createHash } from 'node:crypto';

const { Pool } = pg;
const limit = 5000;
const columns = ['id', 'event_name', 'occurred_at', 'received_at', 'session_id', 'run_id', 'game_version', 'platform', 'device_class', 'language', 'properties'];
let readPool;
let deletePool;

class DashboardConfigurationError extends Error {}

// Only fixed descriptions are emitted: driver messages, connection details and
// arbitrary error properties can contain credentials or other sensitive data.
function describeDashboardError(error) {
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth++) {
    if (current instanceof DashboardConfigurationError || current.code === 'ERR_INVALID_URL')
      return 'Database configuration error.';
    if (current.code === 'ETIMEDOUT' || current.message === 'timeout exceeded when trying to connect' || current.message === 'Connection terminated due to connection timeout')
      return 'Database connection timed out.';
    if (['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(current.code) || (typeof current.code === 'string' && /^08[0-9A-Z]{3}$/.test(current.code)))
      return 'Database network or connection error.';
    if (typeof current.code === 'string' && /^28[0-9A-Z]{3}$/.test(current.code))
      return 'Database authentication error.';
    if (current.code === '42501')
      return 'Database permission denied.';
    if (typeof current.code === 'string' && /^42[0-9A-Z]{3}$/.test(current.code))
      return 'Database SQL query error.';
  }
  return 'Database error (cause unavailable).';
}

function createPool(connectionString) {
  if (!connectionString)
    throw new DashboardConfigurationError();
  return new Pool({ connectionString, max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
}

// Keep PostgreSQL's timestamp and JSON precision when displaying values for deletion.
export const dashboardQuery = `
  SELECT id, event_name,
    to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
    to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at,
    session_id, run_id, game_version, platform, device_class, language,
    jsonb_pretty(properties) AS properties
  FROM public.analytics_events AS events
  WHERE occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz
  ORDER BY events.occurred_at DESC, id DESC
  LIMIT 5001
`;

export async function readEvents(start, end, database = readPool ??= createPool(process.env.ANALYTICS_READ_DATABASE_URL)) {
  return (await database.query(dashboardQuery, [start, end])).rows;
}

export async function deleteEvents(column, value, database) {
  if (!columns.includes(column) || typeof value !== 'string')
    throw new TypeError('Invalid deletion condition.');
  database ??= deletePool ??= createPool(process.env.ANALYTICS_DELETE_DATABASE_URL);
  return (await database.query(`DELETE FROM public.analytics_events WHERE "${column}" = $1`, [value])).rowCount;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const dashboardScript = `
document.getElementById('export-csv').addEventListener('click', () => {
  const table = document.getElementById('events-table');
  const csv = Array.from(table.querySelectorAll('tr'), row =>
    Array.from(row.querySelectorAll('th, td'), cell =>
      '"' + cell.textContent.replace(/"/g, '""') + '"'
    ).join(',')
  ).join('\\r\\n');
  const url = URL.createObjectURL(new Blob(['\\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'analytics-' + table.dataset.date + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
});

const deleteForm = document.getElementById('delete-events');
deleteForm?.addEventListener('submit', event => {
  const column = deleteForm.elements.column.value;
  const value = JSON.stringify(deleteForm.elements.value.value);
  if (!window.confirm('Delete all events where ' + column + ' = ' + value + ' across all dates?'))
    event.preventDefault();
});`;
const scriptHash = createHash('sha256').update(dashboardScript).digest('base64');

const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store, max-age=0',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
};

function dashboardParams(date, code) {
  const params = new URLSearchParams({ date });
  if (code !== null)
    params.set('code', code);
  return params;
}

function page(date, code, rows, canDelete, deletedCount) {
  const truncated = rows.length > limit;
  const cells = rows.slice(0, limit).map(row => `<tr>${columns.map(column => {
    const value = row[column];
    const text = value == null ? '' : value instanceof Date ? value.toISOString() : column === 'properties' && typeof value !== 'string' ? JSON.stringify(value, null, 2) : String(value);
    return `<td>${column === 'properties' ? `<pre>${escapeHtml(text)}</pre>` : escapeHtml(text)}</td>`;
  }).join('')}</tr>`).join('\n');
  const deleteForm = canDelete ? `<form id="delete-events" method="post" action="?${escapeHtml(dashboardParams(date, code))}">
<label>Field <select name="column" required><option value="">Select a field</option>${columns.map(column => `<option value="${column}">${column}</option>`).join('')}</select></label>
<label>Value <input type="text" name="value"></label> <button type="submit">Delete</button>
<span>Matches across all dates.</span></form>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Neon Void Analytics</title>
<style>body{font-family:sans-serif;margin:1.5rem} #delete-events{display:flex;align-items:center;flex-wrap:wrap;gap:.5rem;margin-top:1rem} .table{overflow-x:auto} table{border-collapse:collapse} th,td{border:1px solid #ccc;padding:.4rem;text-align:left;vertical-align:top} pre{margin:0;white-space:pre-wrap;min-width:12rem}</style></head>
<body><h1>Neon Void Analytics</h1><form method="get"><label>Date (UTC) <input type="date" name="date" value="${escapeHtml(date)}" required></label>${code === null ? '' : `<input type="hidden" name="code" value="${escapeHtml(code)}">`} <button type="submit">Load / Refresh</button></form>
${deleteForm}${deletedCount === null ? '' : `<p role="status">Events deleted: ${escapeHtml(deletedCount)}</p>`}
<p>Events found: ${truncated ? 'more than 5000' : rows.length}</p>${truncated ? '<p>Limit exceeded: showing the newest 5000 events.</p>' : ''}
<button type="button" id="export-csv">Download CSV</button>
<div class="table"><table id="events-table" data-date="${escapeHtml(date)}"><thead><tr>${columns.map(column => `<th>${escapeHtml(column)}</th>`).join('')}</tr></thead><tbody>${cells}</tbody></table></div><script>${dashboardScript}</script></body></html>`;
}

async function handleDeletion(request, url, date, code, deleteMatchingEvents, context) {
  // Referrer-Policy can make the Origin of a browser form POST "null".
  const site = request.headers.get('sec-fetch-site');
  if (site ? site !== 'same-origin' : request.headers.get('origin') !== url.origin)
    return { status: 403, headers, body: 'Delete requests must originate from the dashboard.' };
  if (!deleteMatchingEvents)
    return { status: 503, headers, body: 'Event deletion is not configured.' };

  let form;
  try {
    form = await request.formData();
  } catch {
    return { status: 400, headers, body: 'Invalid delete form.' };
  }
  const fields = form.getAll('column');
  const values = form.getAll('value');
  if (fields.length !== 1 || values.length !== 1 || !columns.includes(fields[0]) || typeof values[0] !== 'string')
    return { status: 400, headers, body: 'Select one field and enter one value.' };

  try {
    const count = await deleteMatchingEvents(fields[0], values[0]);
    const params = dashboardParams(date, code);
    params.set('deleted', count);
    return { status: 303, headers: { ...headers, Location: `${url.pathname}?${params}` } };
  } catch (error) {
    if (typeof error?.code === 'string' && /^22[0-9A-Z]{3}$/.test(error.code))
      return { status: 400, headers, body: 'Invalid value for the selected field.' };
    context?.error(`analyticsDashboard delete: ${describeDashboardError(error)}`);
    return { status: 500, headers, body: 'Unable to delete events.' };
  }
}

export function createDashboardHandler({ queryEvents = readEvents, deleteMatchingEvents = process.env.ANALYTICS_DELETE_DATABASE_URL ? deleteEvents : null, getCurrentDate = () => new Date() } = {}) {
  return async function dashboard(request, context) {
    const url = new URL(request.url);
    const dates = url.searchParams.getAll('date');
    const codes = url.searchParams.getAll('code');
    const date = dates.length ? dates[0] : getCurrentDate().toISOString().slice(0, 10);
    const start = new Date(`${date}T00:00:00.000Z`);
    if (dates.length > 1 || codes.length > 1 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== date || date === '9999-12-31')
      return { status: 400, headers, body: 'Invalid date.' };
    const code = codes[0] ?? null;
    if (request.method === 'POST')
      return handleDeletion(request, url, date, code, deleteMatchingEvents, context);

    const end = new Date(start.getTime() + 86400000);
    const count = url.searchParams.get('deleted');
    try {
      const rows = await queryEvents(start.toISOString(), end.toISOString());
      return { status: 200, headers, body: page(date, code, rows, Boolean(deleteMatchingEvents), /^\d+$/.test(count) ? count : null) };
    } catch (error) {
      const diagnostic = describeDashboardError(error);
      context?.error(`analyticsDashboard: ${diagnostic}`);
      const body = process.env.AZURE_FUNCTIONS_ENVIRONMENT === 'Development'
        ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Neon Void Analytics</title></head><body><h1>Neon Void Analytics</h1><p>Unable to load analytics.</p><p>${escapeHtml(diagnostic)}</p></body></html>`
        : 'Unable to load analytics.';
      return { status: 500, headers, body };
    }
  };
}

app.http('analyticsDashboard', { methods: ['GET', 'POST'], authLevel: 'function', route: 'dashboard', handler: createDashboardHandler() });
