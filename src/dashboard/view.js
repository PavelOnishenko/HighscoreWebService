import { fields, columns } from './fields.js';
import { readFileSync } from 'node:fs';
import { initDashboard } from './client.js';

export const dashboardScript = `(${initDashboard})();`.replace(/\r\n/g, '\n');
const styles = readFileSync(new URL('./style.css', import.meta.url), 'utf8');
export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function dashboardParams(date, to, code) {
  const params = new URLSearchParams({ date });
  if (to !== date) params.set('to', to);
  if (code !== null) params.set('code', code);
  return params;
}

function cell(name, value) {
  if (value == null) return '<td></td>';
  if (fields[name] === 'json') {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    return `<td><button class="json" aria-expanded="false">${escapeHtml(text)}</button></td>`;
  }
  return `<td>${escapeHtml(value instanceof Date ? value.toISOString() : value)}</td>`;
}

export function page(date, to, code, rows, deletedCount, limit) {
  const truncated = rows.length > limit;
  const cells = rows.slice(0, limit).map(row =>
    `<tr>${columns.map(name => cell(name, row[name])).join('')}</tr>`
  ).join('\n');
  const headings = columns.map(name =>
    `<th scope="col" data-type="${fields[name]}"><button class="sort">${name}</button><button class="filter" aria-label="Filter ${name}" aria-haspopup="dialog"></button></th>`
  ).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Neon Void Analytics</title><style>${styles}</style></head>
<body><h1>Neon Void Analytics</h1>
<form method="get" id="period">
<label>From (UTC) <input type="date" min="0001-01-01" max="9999-12-30" name="date" value="${date}" required></label>
<label>Through (UTC) <input type="date" min="0001-01-01" max="9999-12-30" name="to" value="${to}" required></label>
${code === null ? '' : `<input type="hidden" name="code" value="${escapeHtml(code)}">`}
<button class="primary">Load / Refresh</button>
</form>
<details><summary>Delete events</summary>
<form id="delete-events" method="post" action="?${escapeHtml(dashboardParams(date, to, code))}">
<label>Field <select name="column" required><option value="">Select a field</option>${columns.map(column => `<option value="${column}">${column}</option>`).join('')}</select></label>
<label>Value <input type="text" name="value"></label> <button type="submit">Delete</button>
<span>Matches across all dates, ignoring table filters.</span></form></details>
${deletedCount === null ? '' : `<p role="status">Events deleted: ${escapeHtml(deletedCount)}</p>`}
${truncated ? `<p class="warning">Limit exceeded. Filters, sorting and CSV cover only the newest ${limit} events. Narrow the period to see older events.</p>` : ''}
<div class="toolbar">
<span>Events found: ${truncated ? 'more than ' + limit : rows.length}</span>
<strong id="count" aria-live="polite"></strong>
<button id="reset">Reset filters &amp; sort</button>
<button id="toggle">Expand all</button>
<button id="export-csv">Download CSV</button>
</div>
<div class="table"><table id="events-table" data-date="${date === to ? date : date + '_' + to}">
<thead><tr>${headings}</tr></thead><tbody>${cells}</tbody></table></div>
<p id="empty" hidden>No matching events.</p>
<dialog aria-labelledby="filter-title"><form id="criteria">
<h2 id="filter-title"></h2>
<select aria-label="Condition" id="operator"></select>
<input aria-label="Filter value" id="first">
<input aria-label="Upper bound" id="last">
<div id="choices" hidden></div>
<div class="actions"><button type="button" id="clear">Clear filter</button>
<button type="button" id="cancel">Cancel</button><button class="primary">Apply</button></div>
</form></dialog>
<div id="preview" role="tooltip" hidden></div>
<script>${dashboardScript}</script></body></html>`;
}
