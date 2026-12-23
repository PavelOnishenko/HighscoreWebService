# Analytics dashboard

## Using the table

Choose **From** and **Through** using the calendar controls and click **Load / Refresh**. Both days count in UTC. For example, `?date=2024-02-28&to=2024-02-29` includes the entire leap day. Omitting `to` selects a single day. The default is today in UTC.

Click a heading to sort ascending, then again for descending. Blank cells come last. Use the funnel beside any heading to apply a condition. Active funnels turn blue and show the condition on hover. Conditions across columns must all match. **Clear filter** removes one condition. **Reset filters & sort** restores the original order and all loaded events.

| Field type | Filtering | Sorting |
| --- | --- | --- |
| text | Case-insensitive contains, excludes, prefix, suffix, equality or exact checkboxes under **Select values** | Locale-aware, with numeric segments |
| integer | Equality, comparisons and inclusive ranges | Exact integer order, including PostgreSQL bigint IDs |
| number | Equality, comparisons and inclusive ranges | JavaScript numeric order for finite floating-point values |
| timestamp | UTC day, before, after or inclusive day range | UTC instant including microseconds |
| json | Text conditions on the formatted JSON document | Same collation as text |

All columns also support blank and nonblank checks. Null and empty strings appear blank. JSON keys are part of the document, not individual columns.

Use the controls above or below the table to move one or five pages in either direction, or jump to the first or last page. Pages show 25 rows by default, with 10, 50 and 100 also available. Changing the page size, filters or sort returns to the first page. CSV includes matches from every page.

Rows start on one line. Hover or focus a JSON cell for the full scrollable preview. Press Escape to dismiss it. Click the cell or use Enter or Space to toggle it. **Expand all** and **Collapse all** affect every loaded row. CSV always includes complete values in the filtered order.

PostgreSQL selects the newest 5,000 events in the period. When the page warns of additional results, narrow the period before drawing conclusions from filters or CSV. Reloading resets local table state. **Delete events** continues to use a single equality across all dates. Filters and the date range do not constrain deletion.

## Implementation and extension

The Azure Function renders HTML with a native table, date inputs and a modal dialog. The bounded dataset lets the browser filter and sort locally without another request, frontend build step or remote scripts. The server embeds the self-contained function in `src/dashboard/client.js` under its CSP hash. Keep external data in escaped markup and read cell text through the DOM. The CSS is read once at module load. jsdom is a development dependency for running the rendered page in Node tests.

After creating a database column, add one entry such as `score: 'integer'` in `src/dashboard/fields.js`. Use trusted, lowercase SQL identifiers. The registry determines the SELECT projection, display order, controls, CSV and allowed deletion fields. Review visibility and deletion access before adding a field. This explicit list keeps private database additions out of the dashboard. The timestamp and JSON projections expect timestamptz and jsonb respectively.

Run `npm test`. For a browser check, load events with different JSON lengths, compare collapsed row heights, hover and expand one cell, and check the global toggle. Combine two filters, sort, and compare CSV against visible rows.
