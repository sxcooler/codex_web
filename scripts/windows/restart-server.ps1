# Schedule from the hosting Codex turn, then finish the reply before the printed time.
# -CheckOnly exercises the interactive task without stopping the server.
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$RequireIdle,
    [switch]$Diagnostics,
    [switch]$JsonOutput,
    [string]$ForceScopeFile,
    [ValidatePattern('^[a-f0-9]{32}$')][string]$AttemptId,
    [ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedInstance,
    [ValidateRange(5, 3600)][int]$DelaySeconds = 5,
    [switch]$Worker,
    [string]$RequestFile
)
. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location -LiteralPath $projectRoot

function Get-ManagedServer {
    $json = & $nodePath --input-type=module -e "import {managedServer} from './scripts/server-control.ts'; import {instanceFingerprint,supportsMaintenance} from './scripts/managed-instance.ts'; const server = await managedServer(); console.log(JSON.stringify(server ? {pid:server.pid, origin:server.origin, diagnosticsEnabled:server.diagnosticsEnabled === true, instanceFingerprint:instanceFingerprint(server), maintenanceProtocol:server.maintenanceProtocol, maintenanceSupported:supportsMaintenance(server), restartAttemptId:server.restartAttemptId} : null));"
    if ($LASTEXITCODE -ne 0) { throw 'Cannot verify the managed server.' }
    $server = $json | ConvertFrom-Json
    if (-not $server) { throw 'No managed server. In desktop PowerShell, stop the manually launched server and run scripts/windows/start-server.ps1 -Background.' }
    return $server
}

function Write-RestartReceipt([string]$Path, $Value) {
    $temporary = "$Path.$PID.tmp"
    $Value | ConvertTo-Json -Depth 8 -Compress | Set-Content -LiteralPath $temporary -Encoding UTF8
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $Path) }
}

if ($Worker) {
    if (-not $RequestFile) { throw 'Worker requires a request file.' }
    $log = "$RequestFile.log"
    $stage = if ($CheckOnly) { 'precheck' } else { 'not-stopped' }
    $reasonCode = 'identity'
    $newProcessId = 0
    $listenerVerified = $false
    $httpStatus = 0
    $oldStopped = $false
    try {
        $request = Get-Content -LiteralPath $RequestFile -Raw | ConvertFrom-Json
        if ($request.attemptId -and ($request.attemptId -cnotmatch '^[a-f0-9]{32}$' -or [IO.Path]::GetFileName($RequestFile) -cne "CodexWeb-Restart-$($request.attemptId).json")) { throw 'Restart attempt identity changed.' }
        if ((Get-Process -Id $PID).SessionId -ne $request.sessionId) { throw 'Worker session differs from the verified desktop session; nothing was stopped.' }
        foreach ($property in $request.environment.PSObject.Properties) { [Environment]::SetEnvironmentVariable($property.Name, $property.Value, 'Process') }
        if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'dist/index.html'))) { throw 'Run npm run build first.' }
        foreach ($path in @('.local/update-lock.json', '.local/updates/pending.json')) {
            if (Test-Path -LiteralPath (Join-Path $projectRoot $path)) { throw 'An update is pending; recover it before restarting.' }
        }
        $old = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$request.oldPid)"
        if (-not $old -or $old.CreationDate.ToUniversalTime().ToString('o') -ne $request.oldStarted) { throw 'Old server identity changed; nothing was stopped.' }
        $server = Get-ManagedServer
        if (-not $server.maintenanceSupported -or ($request.PSObject.Properties['maintenanceProtocol'] -and $request.maintenanceProtocol -ne $server.maintenanceProtocol)) {
            $reasonCode = 'protocol'
            throw 'The maintenance protocol is incompatible or changed. Check active work and use the original installation for migration.'
        }
        $owners = @(Get-NetTCPConnection -State Listen -LocalPort $request.port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
        if ($server.pid -ne $request.oldPid -or $owners.Count -ne 1 -or $owners[0] -ne $server.pid) { throw 'Server or listener identity changed; nothing was stopped.' }
        if ($request.PSObject.Properties['instanceFingerprint'] -and $request.instanceFingerprint -cne $server.instanceFingerprint) { throw 'Managed server identity changed since preflight; nothing was stopped.' }
        $status = 'ready'
        $message = "Desktop Session $($request.sessionId) and current server verified."
        if (-not $CheckOnly) {
            $stopArgs = @(if ($request.forceScope) { @('--stop-for-restart', $RequestFile) } else { @('--stop-if-idle') })
            $previousErrorAction = $ErrorActionPreference
            try {
                $ErrorActionPreference = 'Continue'
                $env:CODEX_WEB_EXPECTED_INSTANCE = $server.instanceFingerprint
                $env:CODEX_WEB_EXPECTED_MAINTENANCE_PROTOCOL = [string]$server.maintenanceProtocol
                & $nodePath (Join-Path $projectRoot 'scripts/server-control.ts') @stopArgs 2>&1 | Out-File -LiteralPath $log -Append -Encoding UTF8
                $stopExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $previousErrorAction
                Remove-Item Env:CODEX_WEB_EXPECTED_INSTANCE -ErrorAction SilentlyContinue
                Remove-Item Env:CODEX_WEB_EXPECTED_MAINTENANCE_PROTOCOL -ErrorAction SilentlyContinue
            }
            if ($stopExit -ne 0) {
                $reasonCode = 'stop'
                if ($stopExit -eq 2) { $stage = 'stop-unconfirmed' }
                if ($stopExit -eq 3) { $reasonCode = 'activity' }
                throw 'Managed stop failed; no process was forcibly killed.'
            }
            $oldStopped = $true
            $stage = 'startup'
            $reasonCode = 'startup'
            for ($attempt = 0; $attempt -lt 100; $attempt++) {
                if (-not (Get-NetTCPConnection -State Listen -LocalPort $request.port -ErrorAction SilentlyContinue)) { break }
                Start-Sleep -Milliseconds 200
            }
            if (Get-NetTCPConnection -State Listen -LocalPort $request.port -ErrorAction SilentlyContinue) { throw 'Web port is still occupied; no other process was stopped.' }
            $diagnosticArgs = @()
            if ($request.diagnosticsEnabled -or $server.diagnosticsEnabled) { $diagnosticArgs = @('--diagnostics') }
            try {
                $ErrorActionPreference = 'Continue'
                $env:CODEX_WEB_RESTART_ATTEMPT_ID = $request.attemptId
                & $nodePath (Join-Path $projectRoot 'scripts/server-control.ts') --background @portableArgs @diagnosticArgs 2>&1 | Out-File -LiteralPath $log -Append -Encoding UTF8
                if ($LASTEXITCODE -ne 0) { throw "Background startup failed; inspect $log" }
            } finally {
                $ErrorActionPreference = $previousErrorAction
                Remove-Item Env:CODEX_WEB_RESTART_ATTEMPT_ID -ErrorAction SilentlyContinue
            }
            $stage = 'verification'
            $reasonCode = 'verification'
            $new = Get-ManagedServer
            $newProcessId = $new.pid
            if ($request.attemptId -and $new.restartAttemptId -cne $request.attemptId) { throw 'The new server belongs to a different attempt.' }
            if (-not $new.maintenanceSupported) { throw 'New server maintenance protocol verification failed.' }
            if ($diagnosticArgs.Count -and -not $new.diagnosticsEnabled) { throw 'New server did not enable the requested diagnostics.' }
            $owners = @(Get-NetTCPConnection -State Listen -LocalPort $request.port | Select-Object -ExpandProperty OwningProcess -Unique)
            if ($new.pid -eq $request.oldPid -or (Get-Process -Id $new.pid).SessionId -ne $request.sessionId -or $owners.Count -ne 1 -or $owners[0] -ne $new.pid) { throw 'New server PID, session or listener verification failed.' }
            $listenerVerified = $true
            $response = Invoke-WebRequest -Uri "http://127.0.0.1:$($request.port)/api/auth/session" -Headers @{Host=([uri]$new.origin).Authority} -UseBasicParsing -TimeoutSec 10
            $httpStatus = $response.StatusCode
            if ($response.StatusCode -ne 200) { throw 'New server HTTP check failed.' }
            $status = 'success'
            $message = "New server is in Session $($request.sessionId); listener and HTTP 200 verified."
            $stage = 'verified'
        }
    } catch {
        $status = 'failed'
        $message = $_.Exception.Message
    }
    Write-RestartReceipt "$RequestFile.result.json" @{
        formatVersion=1;attemptId=$request.attemptId;time=(Get-Date -Format o);status=$status;stage=$stage;message=$message
        reasonCode=$(if ($status -eq 'failed') { $reasonCode });oldPid=$request.oldPid;oldStopped=$oldStopped;newPid=$newProcessId
        maintenanceProtocol=$(if ($new) { $new.maintenanceProtocol } elseif ($server) { $server.maintenanceProtocol })
        instanceAttemptId=$new.restartAttemptId
        diagnosticsEnabled=[bool]($new -and $new.diagnosticsEnabled);listenerVerified=$listenerVerified;httpStatus=$httpStatus
    }
    "$(Get-Date -Format o) $status $message" | Add-Content -LiteralPath $log -Encoding UTF8
    if (-not $CheckOnly -and $request.taskName) { Unregister-ScheduledTask -TaskName $request.taskName -Confirm:$false -ErrorAction SilentlyContinue }
    if ($status -eq 'failed') { Write-Error $message -ErrorAction Continue; exit 1 }
    exit 0
}

if (-not $AttemptId) { $AttemptId = [Guid]::NewGuid().ToString('N') }
$taskName = 'CodexWeb-Restart-' + $AttemptId
$RequestFile = Join-Path $projectRoot ".local/web/$taskName.json"
if ((Test-Path -LiteralPath $RequestFile) -or (Test-Path -LiteralPath "$RequestFile.result.json")) { throw 'This restart attempt already has a request or result.' }
$scheduled = $false
$registered = $false
$stage = 'precheck'
$reasonCode = 'preflight'
try {
$server = Get-ManagedServer
if (-not $server.maintenanceSupported) {
    $reasonCode = 'protocol'
    throw 'The maintenance protocol is incompatible. Check active work and use the original installation for migration.'
}
if ($ExpectedInstance -and $ExpectedInstance -cne $server.instanceFingerprint) {
    $reasonCode = 'identity'
    throw 'Managed server identity changed since the restart precheck.'
}
$old = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$server.pid)"
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$desktops = @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | Where-Object { $_.SessionId -gt 0 -and (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid).Sid -eq $identity.User.Value } | Select-Object -ExpandProperty SessionId -Unique)
if ($desktops.Count -ne 1) { throw 'Cannot identify one desktop session for this user. Run this script from the intended desktop PowerShell.' }
$config = Get-Content -LiteralPath (Join-Path $projectRoot '.local/web/config.json') -Raw | ConvertFrom-Json
$port = if ($env:PORT -and -not $portableArgs) { [int]$env:PORT } elseif ($config.port) { [int]$config.port } else { 3000 }
$environment = @{}
foreach ($key in @('PORT', 'WEB_ORIGIN', 'WORK_ROOT', 'CODEX_BIN')) { $environment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }
$forceScope = if ($ForceScopeFile) { Get-Content -LiteralPath $ForceScopeFile -Raw | ConvertFrom-Json } else { $null }
@{attemptId=$AttemptId;oldPid=$old.ProcessId;oldStarted=$old.CreationDate.ToUniversalTime().ToString('o');instanceFingerprint=$server.instanceFingerprint;maintenanceProtocol=$server.maintenanceProtocol;sessionId=$desktops[0];port=$port;taskName=$taskName;environment=$environment;requireIdle=[bool]$RequireIdle;diagnosticsEnabled=[bool]$Diagnostics;forceScope=$forceScope} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $RequestFile -Encoding UTF8
$shell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Worker -RequestFile `"$RequestFile`""
$level = if ((New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { 'Highest' } else { 'Limited' }
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel $level
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
    $action = New-ScheduledTaskAction -Execute $shell -Argument "$arguments -CheckOnly" -WorkingDirectory $projectRoot
    Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings | Out-Null
    $registered = $true
    Start-ScheduledTask -TaskName $taskName
    for ($attempt = 0; $attempt -lt 100; $attempt++) {
        if ((Test-Path -LiteralPath "$RequestFile.result.json") -and (Get-ScheduledTask -TaskName $taskName).State -ne 'Running') { break }
        Start-Sleep -Milliseconds 300
    }
    if ((Get-ScheduledTask -TaskName $taskName).State -eq 'Running') { throw 'Desktop preflight timed out; no restart scheduled.' }
    $result = Get-Content -LiteralPath "$RequestFile.result.json" -Raw | ConvertFrom-Json
    if ($result.status -ne 'ready') {
        if ($result.reasonCode) { $reasonCode = $result.reasonCode }
        throw $result.message
    }
    if ($CheckOnly) { Write-Output "Preflight passed. Service unchanged. Result: $RequestFile.result.json" }
    else {
        $stage = 'schedule'
        $reasonCode = 'schedule'
        $when = (Get-Date).AddSeconds($DelaySeconds)
        $action = New-ScheduledTaskAction -Execute $shell -Argument $arguments -WorkingDirectory $projectRoot
        $receipt = @{formatVersion=1;attemptId=$AttemptId;scheduledAt=$when.ToUniversalTime().ToString('o');file=[IO.Path]::GetFileName($RequestFile);oldPid=$server.pid;diagnosticsRequired=[bool]($Diagnostics -or $server.diagnosticsEnabled);state='scheduling'}
        $latestPath = Join-Path $projectRoot '.local/web/restart-latest.json'
        if (Test-Path -LiteralPath $latestPath) {
            $previous = Get-Content -LiteralPath $latestPath -Raw | ConvertFrom-Json
            $previous.PSObject.Properties.Remove('previous')
            $receipt.previous = $previous
        }
        Write-RestartReceipt "$RequestFile.schedule.json" $receipt
        Write-RestartReceipt $latestPath $receipt
        Set-ScheduledTask -TaskName $taskName -Action $action -Trigger (New-ScheduledTaskTrigger -Once -At $when) | Out-Null
        $scheduled = $true
        $receipt.state = 'scheduled'
        Write-RestartReceipt $latestPath $receipt
        Write-RestartReceipt "$RequestFile.schedule.json" $receipt
        if ($JsonOutput) { Write-Output ($receipt | ConvertTo-Json -Compress) }
        else {
            Write-Output "Scheduled for $($when.ToString('yyyy-MM-dd HH:mm:ss zzz')) in Session $($desktops[0]). Finish this reply before then. Do not start new work until refresh."
            Write-Output "Result (ready means preflight only): $RequestFile.result.json"
        }
    }
} catch {
    if (-not $scheduled) {
        Write-RestartReceipt "$RequestFile.result.json" @{formatVersion=1;attemptId=$AttemptId;time=(Get-Date -Format o);status='failed';stage=$stage;reasonCode=$reasonCode;message=$_.Exception.Message;oldStopped=$false}
    }
    throw
} finally {
    if ($registered -and -not $scheduled) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue }
}
