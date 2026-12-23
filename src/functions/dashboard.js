import { columns, projection } from '../dashboard/fields.js';
import { escapeHtml, dashboardScript, dashboardParams, page } from '../dashboard/view.js';
import { app } from '@azure/functions';
import pg from 'pg';
import { createHash } from 'node:crypto';

const { Pool } = pg;
const limit = 5000;
let dashboardPool;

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

function getDashboardPool() {
  if (!dashboardPool) {
    const connectionString = process.env.ANALYTICS_READ_DATABASE_URL;
    if (!connectionString)
      throw new DashboardConfigurationError();
    dashboardPool = new Pool({ connectionString, max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
  }
  return dashboardPool;
}

// Keep PostgreSQL's timestamp and JSON precision when displaying values for deletion.
export const dashboardQuery = `
  SELECT ${columns.map(projection).join(', ')}
  FROM public.analytics_events AS events
  WHERE occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz
  ORDER BY events.occurred_at DESC, id DESC
  LIMIT 5001
`;

export async function readEvents(start, end, database = getDashboardPool()) {
  return (await database.query(dashboardQuery, [start, end])).rows;
}

export async function deleteEvents(column, value, database) {
  if (!columns.includes(column) || typeof value !== 'string')
    throw new TypeError('Invalid deletion condition.');
  database ??= getDashboardPool();
  return (await database.query(`DELETE FROM public.analytics_events WHERE "${column}" = $1`, [value])).rowCount;
}

const scriptHash = createHash('sha256').update(dashboardScript).digest('base64');

const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store, max-age=0',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
};

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000') || value === '9999-12-31')
    return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function handleDeletion(request, url, date, to, code, deleteMatchingEvents, context) {
  // Referrer-Policy can make the Origin of a browser form POST "null".
  const site = request.headers.get('sec-fetch-site');
  if (site ? site !== 'same-origin' : request.headers.get('origin') !== url.origin)
    return { status: 403, headers, body: 'Delete requests must originate from the dashboard.' };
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
    const params = dashboardParams(date, to, code);
    params.set('deleted', count);
    return { status: 303, headers: { ...headers, Location: `${url.pathname}?${params}` } };
  } catch (error) {
    if (typeof error?.code === 'string' && /^22[0-9A-Z]{3}$/.test(error.code))
      return { status: 400, headers, body: 'Invalid value for the selected field.' };
    context?.error(`analyticsDashboard delete: ${describeDashboardError(error)}`);
    if (error?.code === '42501')
      return { status: 403, headers, body: 'The dashboard database role needs DELETE permission.' };
    return { status: 500, headers, body: 'Unable to delete events.' };
  }
}

export function createDashboardHandler({ queryEvents = readEvents, deleteMatchingEvents = deleteEvents, getCurrentDate = () => new Date() } = {}) {
  return async function dashboard(request, context) {
    const url = new URL(request.url);
    const dates = url.searchParams.getAll('date');
    const codes = url.searchParams.getAll('code');
    const date = dates.length ? dates[0] : getCurrentDate().toISOString().slice(0, 10);
    const ends = url.searchParams.getAll('to');
    const to = ends[0] ?? date;
    if (dates.length > 1 || ends.length > 1 || codes.length > 1 || !validDate(date) || !validDate(to) || date > to)
      return { status: 400, headers, body: 'Invalid UTC date range.' };
    const code = codes[0] ?? null;
    if (request.method === 'POST')
      return handleDeletion(request, url, date, to, code, deleteMatchingEvents, context);

    const start = new Date(date);
    const end = new Date(Date.parse(to) + 86400000);
    const count = url.searchParams.get('deleted');
    try {
      const rows = await queryEvents(start.toISOString(), end.toISOString());
      return { status: 200, headers, body: page(date, to, code, rows, /^\d+$/.test(count) ? count : null, limit) };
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
