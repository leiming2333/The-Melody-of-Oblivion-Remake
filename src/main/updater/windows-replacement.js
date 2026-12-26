const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

function waitForExitScript(parentPid, cancelPath = null) {
  if (!Number.isInteger(parentPid) || parentPid <= 0 || parentPid > 0x7fffffff) {
    throw new Error('更新等待的进程标识无效');
  }
  return `
# Wait for Electron itself to exit and release the single-instance lock.
# A wrapper's executable may already be unlocked while Electron is still alive.
$launcherProcess = Get-Process -Id ${parentPid} -ErrorAction SilentlyContinue
${cancelPath ? `$waitDeadline = [DateTime]::UtcNow.AddMinutes(2)
while ($launcherProcess -and -not $launcherProcess.WaitForExit(200)) {
  if (Test-Path -LiteralPath ${literal(cancelPath)}) { exit 0 }
  if ([DateTime]::UtcNow -ge $waitDeadline) { throw 'Previous launcher did not exit; the verified update remains available' }
}
if (Test-Path -LiteralPath ${literal(cancelPath)}) { exit 0 }` : `if ($launcherProcess -and -not $launcherProcess.WaitForExit(120000)) {
  throw 'Previous launcher did not exit; the verified update remains available'
}`}
`;
}

function launchScript(destination, parentPid = process.pid, { readyPath = null, cancelPath = null } = {}) {
  return `
$ErrorActionPreference = 'Stop'
$destination = ${literal(destination)}
${readyPath ? `[IO.File]::WriteAllText(${literal(readyPath)}, 'MELODY_UPDATE_READY')` : ''}
${waitForExitScript(parentPid, cancelPath)}
Start-Process -FilePath $destination -WindowStyle Hidden
`;
}

function replacementScript(source, destination, parentPid = process.pid, {
  backupPath = `${destination}.old`, journalPath = null, transactionId = null, ready = false,
  rollback = false, launchArguments = [], readyPath = null, cancelPath = null, expectedSha256 = null
} = {}) {
  if (expectedSha256 !== null && !/^[a-f\d]{64}$/i.test(expectedSha256)) throw new Error('Expected update SHA-256 is invalid');
  const launch = `Start-Process -FilePath $destination -WindowStyle Hidden${launchArguments.length ? ` -ArgumentList @(${launchArguments.map(literal).join(', ')})` : ''}`;
  return `
$ErrorActionPreference = 'Stop'
# A helper spawned from a PowerShell 7 session inherits its PSModulePath, which can
# hide this engine's own module root; without it utility cmdlets such as
# Get-FileHash and ConvertFrom-Json cannot auto-load.
$engineModules = Join-Path $PSHOME 'Modules'
if ($engineModules -and $env:PSModulePath -notlike "*$engineModules*") {
  $env:PSModulePath = "$engineModules;$env:PSModulePath"
}
Import-Module Microsoft.PowerShell.Utility -ErrorAction SilentlyContinue
$source = ${literal(source)}
$destination = ${literal(destination)}
$backup = ${literal(backupPath)}
$journal = ${journalPath ? literal(journalPath) : '$null'}
$transactionId = ${transactionId ? literal(transactionId) : '$null'}
$expectedSha256 = ${expectedSha256 ? literal(expectedSha256.toLowerCase()) : '$null'}
function Get-FileSha256([string]$path) {
  # Windows PowerShell reports Get-FileHash as missing on hosts where the utility
  # module cannot load, so hash through the cryptography API instead.
  $stream = [IO.File]::OpenRead($path)
  try {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { ([BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose() }
  } finally { $stream.Dispose() }
}
function Save-Phase([string]$phase, [string]$message = '') {
  if (-not $journal) { return }
  $report = Get-Content -LiteralPath $journal -Raw -Encoding UTF8 | ConvertFrom-Json
  $record = @($report.records | Where-Object { $_.id -eq $transactionId })
  if ($record.Count -ne 1) { throw 'Update transaction disappeared' }
  $record[0].phase = $phase
  $record[0].error = $message
  $temporary = $journal + '.helper-' + [Guid]::NewGuid().ToString() + '.tmp'
  try {
    [IO.File]::WriteAllText($temporary, ($report | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
    [IO.File]::Replace($temporary, $journal, [NullString]::Value)
  } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}
if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw 'Verified update file is missing' }
if ($expectedSha256) {
  # A freshly written package can be briefly held by Defender or the indexer.
  # Retry only the read; a digest mismatch stays fatal.
  $hashDeadline = [DateTime]::UtcNow.AddSeconds(5)
  while ($true) {
    try { $actualSha256 = Get-FileSha256 $source; break }
    catch {
      if ([DateTime]::UtcNow -ge $hashDeadline) { throw }
      Start-Sleep -Milliseconds 200
    }
  }
  if ($actualSha256 -ne $expectedSha256) {
    throw "Verified update file changed before the installer helper started (expected $expectedSha256, found $actualSha256)"
  }
}
Save-Phase 'prepared'
${readyPath ? `[IO.File]::WriteAllText(${literal(readyPath)}, 'MELODY_UPDATE_READY')` : ready ? "[Console]::WriteLine('MELODY_UPDATE_READY'); [Console]::Out.Flush()" : ''}
${waitForExitScript(parentPid, cancelPath)}
$deadline = [DateTime]::UtcNow.AddMinutes(2)
$replaced = $false
try { Save-Phase 'applying' } catch { ${launch}; throw }
while ([DateTime]::UtcNow -lt $deadline) {
  try {
    if ($expectedSha256 -and (Get-FileSha256 $source) -ne $expectedSha256) {
      throw 'Verified update file changed before replacement'
    }
    if (Test-Path -LiteralPath $destination) {
      if (Test-Path -LiteralPath $backup) { throw 'Refusing to overwrite an existing recovery backup' }
      # Same-volume ReplaceFile preserves an executable at the original pathname.
      [IO.File]::Replace($source, $destination, $backup)
    } else { [IO.File]::Move($source, $destination) }
    $replaced = $true
    break
  } catch { $failure = $_.Exception.Message; Start-Sleep -Milliseconds 500 }
}
if ($replaced) {
  try {
    Save-Phase '${rollback ? 'rolled-back' : 'awaiting-health'}'
    ${launch}
  } catch {
    $failure = $_.Exception.Message
    if (Test-Path -LiteralPath $backup) {
      [IO.File]::Replace($backup, $destination, $source)
      try { Save-Phase 'rolled-back' $failure } catch {}
      ${launch}
    } else { Save-Phase 'failed' $failure; throw }
  }
} else {
  Save-Phase 'failed' $failure
  ${launch}
}
`;
}

module.exports = { launchScript, replacementScript };
