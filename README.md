# Highscore and Neon Void Analytics Service

Azure Functions endpoints for the existing Table Storage leaderboard and Neon Void analytics:

- `POST /api/submit` and `GET /api/leaders`: leaderboard.
- `POST /api/events`: anonymous analytics with arbitrary event names and JSON properties stored in Azure Database for PostgreSQL.

## Local setup

For an end-to-end analytics-only check with Docker PostgreSQL, the local Azure
Functions runtime, and a database query, follow the [local analytics
pre-deployment test](docs/local_analytics_testing.md).

1. Install dependencies and Azure Functions Core Tools:
   ```bash
   npm install
   ```
2. Copy `local.settings.example.json` to `local.settings.json`.
3. Create a local PostgreSQL database and apply `database/setup_analytics.sql`.
4. Set `ANALYTICS_DATABASE_URL` in `local.settings.json`.
5. Start Azurite and the API together; the local `scores` table is created automatically:
   ```bash
   npm start
   ```
6. Submit a score:
   ```bash
   curl -X POST http://localhost:7071/api/submit \
     -H 'Content-Type: application/json' \
     -d '{"name":"Ada","score":1234}'
   ```
7. Fetch the leaderboard:
   ```bash
   curl http://localhost:7071/api/leaders
   ```

Run `npm test` for the generic analytics envelope, arbitrary JSON properties, safe logging, CORS, database-failure, and SQL parameterization tests. The request contract is documented in `docs/analytics_events.md`.

## Azure configuration

Follow the detailed [Azure deployment runbook](docs/azure_deployment.md) for a
fresh deployment, an existing-app update, database setup, permissions, publishing,
and live verification.

Create the existing `scores` Table Storage table. Create an Azure Database for PostgreSQL database and apply `database/setup_analytics.sql` with a deployment/admin role. Give the runtime database role only the permissions it needs to connect, use the schema/sequence, and insert into `analytics_events`.

For a runtime role named `analytics_writer`, grant `CONNECT` on the database, `USAGE` on schema `public`, `INSERT` on `analytics_events`, and `USAGE, SELECT` on sequence `analytics_events_id_seq`. Do not grant table update or delete permissions.

Set these Function App settings without committing their values:

- `SCORES_STORAGE_ACCOUNT`
- `ANALYTICS_DATABASE_URL` with `sslmode=verify-full`
- `FUNCTIONS_NODE_BLOCK_ON_ENTRY_POINT_ERROR=true`

Enable Application Insights and HTTPS Only. The HTTP handlers return `Access-Control-Allow-Origin: *`, so do not configure an Azure Function origin allowlist that overrides those headers. The function logs only status, accepted event name, duration, and a short error category through the invocation context. Then publish with:

```bash
func azure functionapp publish <FUNCTION_APP_NAME>
```

## Internal analytics dashboard

`GET /api/dashboard` displays events by their `occurred_at` UTC date, newest first. It shows at most 5,000 rows and reports when more match. **Download CSV** saves the currently displayed table, including its headers, in the same order. The dashboard reads events through a separate read-only database connection.

Create a dedicated login and grant only the access needed (replace the database name and use a securely generated password):

```sql
CREATE ROLE analytics_reader LOGIN PASSWORD '<secure-password>';
GRANT CONNECT ON DATABASE <database_name> TO analytics_reader;
GRANT USAGE ON SCHEMA public TO analytics_reader;
GRANT SELECT ON TABLE public.analytics_events TO analytics_reader;
```

Ensure this role does not inherit broader privileges, including through `PUBLIC`. Set `ANALYTICS_READ_DATABASE_URL` in the `Values` object of the untracked `local.settings.json` to the reader connection string. In Azure, add the same setting to the Function App configuration using a secure value and TLS certificate verification (`sslmode=verify-full`). Do not commit credentials. The role and setting must be provisioned separately; deploying the code does not create them.

In the Azure portal, open the Function App → Functions → `analyticsDashboard` → Function Keys and create a dedicated function key. Open `https://<app>.azurewebsites.net/api/dashboard?code=<function-key>` over HTTPS. The date form retains the `code` parameter. Treat this URL as a secret: browser history and server or proxy access logs can contain it. The function also accepts the standard `x-functions-key` header, though a browser navigation must provide it on every request.

To enable **Delete** on the dashboard, create a dedicated PostgreSQL login with permission to read and delete events. Set `ANALYTICS_DELETE_DATABASE_URL` in the local `Values` object or the Azure Function App configuration. Use TLS certificate verification in Azure (`sslmode=verify-full`). Any key that authorizes the dashboard can authorize deletion once this setting is present.

```sql
CREATE ROLE analytics_deleter LOGIN PASSWORD '<secure-password>';
GRANT CONNECT ON DATABASE <database_name> TO analytics_deleter;
GRANT USAGE ON SCHEMA public TO analytics_deleter;
GRANT SELECT, DELETE ON TABLE public.analytics_events TO analytics_deleter;
```

Choose a column, enter a value, then click **Delete** and confirm. The dashboard deletes every row in the table where the selected column equals the value, across all dates, and shows the number of deleted rows. Use an ISO UTC timestamp for `occurred_at` or `received_at`, and a complete JSON value for `properties`. The reader and writer roles retain their existing grants.

For a local check, apply the schema, configure the reader URL, start with `npm start`, and open `http://localhost:7071/api/dashboard`. Submit an event using the existing local analytics instructions, then refresh the dashboard and select its UTC date. Azure Functions Core Tools normally disables function-key authorization locally; verify key enforcement in Azure. On errors, the function logs a safe diagnostic category through Azure Functions. When `AZURE_FUNCTIONS_ENVIRONMENT` is `Development` (as set by the local Functions host), the dashboard also displays that category; other environments show only a general error. Original database error messages and connection details are not logged. Run `npm test` for automated checks.
