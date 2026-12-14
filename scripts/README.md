# Analytics query helper

`query-analytics.ps1` reads the checked-in Azure PostgreSQL connection settings
from `analytics-query.config.json` and prompts securely for only the password.

```powershell
# Newest 20 records
.\scripts\query-analytics.ps1

# Filter by event and UTC date/time
.\scripts\query-analytics.ps1 -EventName "tower_upgrade" -Since "2026-08-18" -Limit 50

# A half-open time range (the end is excluded)
.\scripts\query-analytics.ps1 -Since "2026-12-13T00:00:00Z" -Until "2026-12-14T00:00:00Z" -Limit 1000

# All events on December 13, from midnight UTC to the next midnight UTC
.\scripts\query-analytics.ps1 -Day "2026-12-13"

# Follow one session or run
.\scripts\query-analytics.ps1 -SessionId "<UUID>"
.\scripts\query-analytics.ps1 -RunId "<UUID>"
```

`-Since` is inclusive and `-Until` is exclusive. Specify `Z` or an explicit
UTC offset for unambiguous timestamps; values without an offset use the local
machine's timezone. `-Day` accepts `yyyy-MM-dd`, uses UTC, and cannot be
combined with `-Since` or `-Until`. With `-Day`, all matching rows are returned
unless `-Limit` is explicitly supplied. Other queries default to 20 rows and
accept a maximum explicit limit of 1,000.

The script uses the `psql.exe` path and verified Azure PostgreSQL CA bundle
from the config file. Update that file if the server, operational user,
database, port, executable, or certificate location changes.

Before querying, the script obtains the current public IPv4 address from
`https://api.ipify.org` and creates or updates the dedicated
`LocalAnalyticsQuery` Azure PostgreSQL firewall rule. Azure CLI must be signed in.

## Export analytics to CSV

`query-analytics-csv.ps1` accepts the same filters and connection settings as
`query-analytics.ps1`, and writes the results with column headers as CSV. The
default output is `analytics-events.csv` in the current directory; an existing
file at that path is overwritten. Use `-OutputPath` to choose another file.

```powershell
.\scripts\query-analytics-csv.ps1
.\scripts\query-analytics-csv.ps1 -EventName "tower_upgrade" -Limit 50 -OutputPath "tower-upgrades.csv"
.\scripts\query-analytics-csv.ps1 -Day "2026-12-13" -OutputPath "2026-12-13.csv"
```

The export follows the same limit rules as the query helper.
It requires a version of `psql` that supports `--csv`.

## Production analytics maintenance

`manage-analytics.ps1` uses the same config, firewall synchronization, verified
TLS, and secure password prompt. Its default action is the read-only status
report:

```powershell
# PostgreSQL logical sizes plus provisioned, used, and free Azure storage
.\scripts\manage-analytics.ps1
```

Deletion uses `analytics_events.occurred_at` and accepts date-only bounds. Each
date means midnight in the PostgreSQL server timezone; the preview prints the
resolved UTC instants. `From` is inclusive and `To` is exclusive.

```powershell
# Delete events on or after August 23
.\scripts\manage-analytics.ps1 -Action Delete -From 2026-08-23

# Delete events before August 23
.\scripts\manage-analytics.ps1 -Action Delete -To 2026-08-23

# Delete the [August 1, August 23) period
.\scripts\manage-analytics.ps1 -Action Delete -From 2026-08-01 -To 2026-08-23

# Delete every analytics event that exists when the preview runs
.\scripts\manage-analytics.ps1 -Action Delete
```

The script previews the target and requires an exact typed confirmation. It
freezes the target at the highest matching event ID, then commits 10,000-row
batches so events arriving afterward are not deleted. A failed run prints a
resume command containing `-ThroughId` for the original frozen target.

Deletion preserves the table, indexes, other database tables, and event ID
sequence. It does not run `TRUNCATE` or `VACUUM FULL`. PostgreSQL autovacuum can
reuse the dead-row space, but Azure's physical storage-used metric might not
decrease after deletion.

## Clear analytics events

To permanently delete every row in `public.analytics_events`, run:

```powershell
.\scripts\clear-analytics.ps1
```

The script uses the same config, verified TLS certificate, Azure CLI firewall
setup, and password prompt as the query helper. It displays the target server
and database and requires you to type the database name before continuing.
The configured PostgreSQL user needs `DELETE` permission on the table; the
restricted application writer role does not have it. The script reports the
number of deleted events. It keeps the table, schema, and ID sequence, and
does not touch leaderboard scores in Azure Table Storage. Events received after
the deletion can appear in the table, so pause ingestion first if a completely
empty starting point is required. This removes all analytics events, including
any real-user events already collected.
