[CmdletBinding()]
param(
  [ValidateSet('Status', 'Delete')][string]$Action = 'Status',
  [string]$From,
  [string]$To,
  [ValidateRange(1, 100000)][int]$BatchSize = 10000,
  [long]$ThroughId,
  [string]$ConfigPath = (Join-Path $PSScriptRoot 'analytics-query.config.json')
)

$ErrorActionPreference = 'Stop'

function Assert-DateArgument([string]$Name, [string]$Value) {
  if (!$Value) {
    return
  }
  $parsedDate = [datetime]::MinValue
  $valid = [datetime]::TryParseExact($Value, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$parsedDate)
  if (!$valid) {
    throw "$Name must be a valid date in YYYY-MM-DD format."
  }
  $parsedDate
}

function Format-Bytes([double]$Bytes) {
  if ($Bytes -ge 1TB) {
    return '{0:N2} TiB' -f ($Bytes / 1TB)
  }
  if ($Bytes -ge 1GB) {
    return '{0:N2} GiB' -f ($Bytes / 1GB)
  }
  if ($Bytes -ge 1MB) {
    return '{0:N2} MiB' -f ($Bytes / 1MB)
  }
  if ($Bytes -ge 1KB) {
    return '{0:N2} KiB' -f ($Bytes / 1KB)
  }
  '{0:N0} B' -f $Bytes
}

function Invoke-AzureJson([string[]]$Arguments) {
  $output = & az @Arguments --only-show-errors --output json
  if ($LASTEXITCODE -ne 0) {
    throw "Azure CLI command failed: az $($Arguments -join ' ')"
  }
  $json = ($output -join "`n").Trim()
  if (!$json) {
    throw "Azure CLI returned no JSON: az $($Arguments -join ' ')"
  }
  $json | ConvertFrom-Json
}

function Invoke-Psql([string]$Sql, [hashtable]$Variables = @{}) {
  $arguments = @(
    "--host=$($config.server)", "--port=$($config.port)", "--dbname=$($config.database)", "--username=$($config.user)",
    '--no-psqlrc', '--no-align', '--tuples-only', '--quiet', '--set=ON_ERROR_STOP=1'
  )
  foreach ($variable in $Variables.GetEnumerator()) {
    $arguments += "--set=$($variable.Key)=$($variable.Value)"
  }
  $output = $Sql | & $psqlPath $arguments
  if ($LASTEXITCODE -ne 0) {
    throw "psql exited with code $LASTEXITCODE."
  }
  @($output)
}

function Invoke-PsqlJson([string]$Sql, [hashtable]$Variables = @{}) {
  $json = ((Invoke-Psql $Sql $Variables) -join "`n").Trim()
  if (!$json) {
    throw 'PostgreSQL returned no JSON.'
  }
  $json | ConvertFrom-Json
}

function Get-LatestMetric($Metrics, [string]$Name) {
  $metric = @($Metrics.value | Where-Object { $_.name.value -eq $Name })
  if ($metric.Count -ne 1) {
    throw "Azure Monitor did not return exactly one '$Name' metric."
  }
  $points = @($metric[0].timeseries | ForEach-Object { $_.data } | Where-Object { $null -ne $_.average } | Sort-Object timeStamp)
  if (!$points.Count) {
    throw "Azure Monitor returned no recent '$Name' value."
  }
  $points[-1]
}

function Get-RerunCommand([long]$FrozenMaxId) {
  $parts = @('.\scripts\manage-analytics.ps1', '-Action Delete')
  if ($From) {
    $parts += "-From $From"
  }
  if ($To) {
    $parts += "-To $To"
  }
  if ($BatchSize -ne 10000) {
    $parts += "-BatchSize $BatchSize"
  }
  $parts += "-ThroughId $FrozenMaxId"
  $parts -join ' '
}

$fromDate = Assert-DateArgument 'From' $From
$toDate = Assert-DateArgument 'To' $To
if ($fromDate -and $toDate -and $fromDate -ge $toDate) {
  throw 'From must be earlier than To.'
}
if ($Action -eq 'Status' -and ($From -or $To -or $PSBoundParameters.ContainsKey('ThroughId') -or $PSBoundParameters.ContainsKey('BatchSize'))) {
  throw 'From, To, ThroughId, and BatchSize are valid only with -Action Delete.'
}
if ($PSBoundParameters.ContainsKey('ThroughId') -and $ThroughId -le 0) {
  throw 'ThroughId must be greater than zero.'
}
if (!(Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
  throw "Analytics query config was not found: $ConfigPath"
}

$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$requiredSettings = 'server', 'database', 'user', 'port', 'rootCertificate', 'psqlPath', 'azureResourceGroup', 'azurePostgresServer', 'firewallRuleName', 'publicIpEndpoint'
foreach ($setting in $requiredSettings) {
  if (!$config.$setting) {
    throw "Analytics query config is missing '$setting'."
  }
}

$psqlPath = [Environment]::ExpandEnvironmentVariables($config.psqlPath)
$rootCertificate = [Environment]::ExpandEnvironmentVariables($config.rootCertificate)
if (!(Test-Path -LiteralPath $psqlPath -PathType Leaf)) {
  throw "psql was not found: $psqlPath"
}
if (!(Test-Path -LiteralPath $rootCertificate -PathType Leaf)) {
  throw "TLS root certificate bundle was not found: $rootCertificate"
}
if (!(Get-Command az -ErrorAction SilentlyContinue)) {
  throw 'Azure CLI was not found on PATH.'
}

& az account show --output none
if ($LASTEXITCODE -ne 0) {
  throw 'Azure CLI is not signed in. Run az login and retry.'
}

$publicIp = ([string](Invoke-RestMethod -Uri $config.publicIpEndpoint -TimeoutSec 10)).Trim()
$parsedIp = $null
if (![Net.IPAddress]::TryParse($publicIp, [ref]$parsedIp) -or $parsedIp.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) {
  throw "Public IP lookup returned an invalid IPv4 address: $publicIp"
}

$firewallArguments = @('--resource-group', $config.azureResourceGroup, '--server-name', $config.azurePostgresServer, '--name', $config.firewallRuleName)
& az postgres flexible-server firewall-rule show @firewallArguments --output none 2>$null
if ($LASTEXITCODE -eq 0) {
  & az postgres flexible-server firewall-rule update @firewallArguments --start-ip-address $publicIp --end-ip-address $publicIp --output none
} else {
  & az postgres flexible-server firewall-rule create @firewallArguments --start-ip-address $publicIp --end-ip-address $publicIp --output none
}
if ($LASTEXITCODE -ne 0) {
  throw 'Failed to synchronize the Azure PostgreSQL firewall rule.'
}
Write-Host "Azure firewall rule '$($config.firewallRuleName)' now allows $publicIp."

$securePassword = Read-Host "PostgreSQL password for $($config.user)" -AsSecureString
$credential = [pscredential]::new($config.user, $securePassword)
$previousPassword = $env:PGPASSWORD
$previousSslMode = $env:PGSSLMODE
$previousRootCertificate = $env:PGSSLROOTCERT

try {
  $env:PGPASSWORD = $credential.GetNetworkCredential().Password
  $env:PGSSLMODE = 'verify-full'
  $env:PGSSLROOTCERT = (Resolve-Path -LiteralPath $rootCertificate).Path

  if ($Action -eq 'Status') {
    $databaseStatusSql = @'
SELECT json_build_object(
  'timeZone', current_setting('TimeZone'),
  'eventCount', count(*),
  'oldestOccurredAtUtc', CASE WHEN min(occurred_at) IS NULL THEN NULL ELSE to_char(min(occurred_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END,
  'newestOccurredAtUtc', CASE WHEN max(occurred_at) IS NULL THEN NULL ELSE to_char(max(occurred_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END,
  'databaseBytes', pg_database_size(current_database()),
  'tableDataBytes', pg_table_size('analytics_events'),
  'indexBytes', pg_indexes_size('analytics_events'),
  'totalRelationBytes', pg_total_relation_size('analytics_events')
) FROM analytics_events;
'@
    $databaseStatus = Invoke-PsqlJson $databaseStatusSql
    $server = Invoke-AzureJson @('postgres', 'flexible-server', 'show', '--resource-group', $config.azureResourceGroup, '--name', $config.azurePostgresServer)
    if (!$server.id -or $null -eq $server.storage.storageSizeGb -or !$server.storage.autoGrow) {
      throw 'Azure PostgreSQL server metadata is missing id, storageSizeGb, or autoGrow.'
    }
    $metricArguments = @('monitor', 'metrics', 'list', '--resource', $server.id, '--metrics', 'storage_used', 'storage_free',
      'storage_percent', '--interval', 'PT1M', '--offset', '1h', '--aggregation', 'Average')
    $metrics = Invoke-AzureJson $metricArguments
    $used = Get-LatestMetric $metrics 'storage_used'
    $free = Get-LatestMetric $metrics 'storage_free'
    $percent = Get-LatestMetric $metrics 'storage_percent'

    Write-Host "`nPostgreSQL logical usage"
    [pscustomobject]@{
      Server = $config.server
      Database = $config.database
      'Server timezone' = $databaseStatus.timeZone
      Events = [long]$databaseStatus.eventCount
      'Oldest event (UTC)' = $databaseStatus.oldestOccurredAtUtc
      'Newest event (UTC)' = $databaseStatus.newestOccurredAtUtc
      'Database size' = Format-Bytes $databaseStatus.databaseBytes
      'Table data size' = Format-Bytes $databaseStatus.tableDataBytes
      'Index size' = Format-Bytes $databaseStatus.indexBytes
      'Table + indexes' = Format-Bytes $databaseStatus.totalRelationBytes
    } | Format-List | Out-Host

    Write-Host 'Azure physical storage'
    [pscustomobject]@{
      State = $server.state
      'Provisioned capacity' = "$($server.storage.storageSizeGb) GiB"
      'Storage used' = Format-Bytes $used.average
      'Storage free' = Format-Bytes $free.average
      'Storage used percent' = '{0:N2}%' -f $percent.average
      'Storage auto-grow' = $server.storage.autoGrow
      'Metric timestamp (UTC)' = ([datetime]$percent.timeStamp).ToUniversalTime().ToString('o')
    } | Format-List | Out-Host
    $storageWarning = 'Azure storage includes database files, transaction logs, and server logs. DELETE does not immediately ' +
      'lower physical usage; autovacuum makes dead-row space reusable inside PostgreSQL.'
    Write-Warning $storageWarning
    return
  }

  $dateVariables = @{
    from_date = if ($From) { $From } else { '' }
    to_date = if ($To) { $To } else { '' }
    through_id = if ($PSBoundParameters.ContainsKey('ThroughId')) { $ThroughId.ToString() } else { '' }
  }
  $previewSql = @'
WITH bounds AS (
  SELECT NULLIF(:'from_date', '')::date::timestamptz AS from_time,
         NULLIF(:'to_date', '')::date::timestamptz AS to_time
), targets AS (
  SELECT count(*) AS candidate_count, max(id) AS max_id
  FROM analytics_events CROSS JOIN bounds
  WHERE (from_time IS NULL OR occurred_at >= from_time)
    AND (to_time IS NULL OR occurred_at < to_time)
    AND (NULLIF(:'through_id', '') IS NULL OR id <= NULLIF(:'through_id', '')::bigint)
)
SELECT json_build_object(
  'timeZone', current_setting('TimeZone'),
  'fromUtc', CASE WHEN from_time IS NULL THEN NULL ELSE to_char(from_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END,
  'toUtc', CASE WHEN to_time IS NULL THEN NULL ELSE to_char(to_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END,
  'candidateCount', candidate_count,
  'maxId', max_id
) FROM bounds CROSS JOIN targets;
'@
  $preview = Invoke-PsqlJson $previewSql $dateVariables
  $candidateCount = [long]$preview.candidateCount
  Write-Host "`nProduction delete preview"
  [pscustomobject]@{
    Server = $config.server
    Database = $config.database
    'Server timezone' = $preview.timeZone
    'From, inclusive (UTC)' = if ($preview.fromUtc) { $preview.fromUtc } else { 'unbounded' }
    'To, exclusive (UTC)' = if ($preview.toUtc) { $preview.toUtc } else { 'unbounded' }
    'Matching events' = $candidateCount
    'Frozen maximum ID' = if ($preview.maxId) { $preview.maxId } else { 'none' }
    'Batch size' = $BatchSize
  } | Format-List | Out-Host
  if (!$candidateCount) {
    Write-Host 'No matching analytics events. Nothing was deleted.'
    return
  }

  $confirmation = "DELETE $candidateCount EVENTS FROM $($config.database)"
  $enteredConfirmation = Read-Host "Type '$confirmation' to continue"
  if ($enteredConfirmation -cne $confirmation) {
    Write-Host 'Confirmation did not match. Nothing was deleted.'
    return
  }

  $frozenMaxId = [long]$preview.maxId
  $deleteVariables = @{
    from_date = $dateVariables.from_date
    to_date = $dateVariables.to_date
    frozen_max_id = $frozenMaxId.ToString()
    batch_size = $BatchSize.ToString()
  }
  $deleteBatchSql = @'
WITH bounds AS (
  SELECT NULLIF(:'from_date', '')::date::timestamptz AS from_time,
         NULLIF(:'to_date', '')::date::timestamptz AS to_time
), batch AS (
  SELECT id
  FROM analytics_events CROSS JOIN bounds
  WHERE id <= :'frozen_max_id'::bigint
    AND (from_time IS NULL OR occurred_at >= from_time)
    AND (to_time IS NULL OR occurred_at < to_time)
  ORDER BY id
  LIMIT :'batch_size'::integer
), deleted AS (
  DELETE FROM analytics_events AS event
  USING batch
  WHERE event.id = batch.id
  RETURNING event.id
)
SELECT count(*) FROM deleted;
'@
  $totalDeleted = 0L
  try {
    while ($true) {
      $batchDeleted = [long](((Invoke-Psql $deleteBatchSql $deleteVariables) -join '').Trim())
      if (!$batchDeleted) {
        break
      }
      $totalDeleted += $batchDeleted
      Write-Host "Deleted $batchDeleted events in this batch; $totalDeleted total."
    }
  } catch {
    Write-Warning "Deletion stopped after $totalDeleted events."
    Write-Host "Rerun the frozen target with:`n$(Get-RerunCommand $frozenMaxId)"
    throw
  }
  Write-Host "Deletion complete. Deleted $totalDeleted events."
  if ($totalDeleted -ne $candidateCount) {
    Write-Warning "$candidateCount events matched at preview time; another process may have changed some rows before deletion."
  }
  Write-Warning 'Physical Azure storage might not drop after DELETE. Autovacuum will make the freed table space reusable; this script does not run VACUUM FULL.'
} finally {
  $env:PGPASSWORD = $previousPassword
  $env:PGSSLMODE = $previousSslMode
  $env:PGSSLROOTCERT = $previousRootCertificate
  $credential = $null
  $securePassword = $null
}
