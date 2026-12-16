# Windows CI smoke test for ai-archive-suite tray / autostart.
# Intended location in repo: scripts/windows_smoke.ps1
# Run only on a disposable Windows runner: it registers a scheduled task,
# starts the tray daemon + server on 127.0.0.1:18765, then cleans up.
$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $ProjectDir "install_autostart.bat"))) {
    # When run from the prepared copy outside the repo, fall back to cwd.
    $ProjectDir = (Get-Location).Path
}
$TaskName = "AIArchiveSuiteDaemon"
$BaseUrl = "http://127.0.0.1:18765"
$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"

function Assert($cond, $msg) { if (-not $cond) { throw "ASSERT FAILED: $msg" } }
function Test-Health {
    try {
        $h = Invoke-RestMethod -Uri "$BaseUrl/api/health" -Method GET -TimeoutSec 3
        return ($h.status -eq "ok")
    } catch { return $false }
}
function Wait-Health($wantUp, $timeoutSec, $label) {
    $deadline = (Get-Date).AddSeconds($timeoutSec)
    while ((Get-Date) -lt $deadline) {
        if ((Test-Health) -eq $wantUp) { return $true }
        Start-Sleep -Milliseconds 500
    }
    throw "Timed out waiting for health=$wantUp ($label)"
}

try {
    # 1. PowerShell syntax of the tray daemon must parse cleanly.
    $tokens = $null; $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $ProjectDir "tray_daemon.ps1"), [ref]$tokens, [ref]$errors)
    Assert ($errors.Count -eq 0) "tray_daemon.ps1 parse errors: $($errors[0].Message)"
    Write-Host "[ok] tray_daemon.ps1 parses"

    # 2. Install autostart (registers Task Scheduler task, HKCU Run fallback,
    #    and immediately starts the tray daemon).
    & cmd.exe /c "`"$(Join-Path $ProjectDir 'install_autostart.bat')`" --no-pause"
    Assert ($LASTEXITCODE -eq 0) "install_autostart.bat exit $LASTEXITCODE"

    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $runVal = (Get-ItemProperty -Path $RunKey -Name $TaskName -ErrorAction SilentlyContinue).$TaskName
    if ($task) {
        $actionText = ($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join " "
        Assert ($actionText -match "wscript\.exe") "task action not wscript: $actionText"
        Assert ($actionText -match "start_tray\.vbs") "task action not start_tray.vbs: $actionText"
        Write-Host "[ok] ScheduledTask registered: $actionText"
    } else {
        Assert ($runVal -match "start_tray\.vbs") "neither task nor HKCU Run points at start_tray.vbs (run=$runVal)"
        Write-Host "[ok] HKCU Run fallback registered: $runVal"
    }

    # 3. Tray should have started the server.
    Wait-Health $true 90 "initial start via tray"
    Write-Host "[ok] server healthy on $BaseUrl"

    # 4. Graceful shutdown via token, then tray watchdog (15s timer,
    #    Stopping flag only set from tray menu) should restart it.
    $cfg = Get-Content (Join-Path $ProjectDir "config.json") -Raw | ConvertFrom-Json
    Assert ($cfg.api_token) "config.json has no api_token"
    Invoke-RestMethod -Uri "$BaseUrl/api/shutdown" -Method POST `
        -Headers @{ "X-Archive-Token" = $cfg.api_token } -TimeoutSec 5 | Out-Null
    Wait-Health $false 20 "after /api/shutdown"
    Write-Host "[ok] graceful shutdown worked"
    Wait-Health $true 45 "tray watchdog restart"
    Write-Host "[ok] tray watchdog restarted server"
}
finally {
    # 5. Cleanup: uninstall, stop tray daemon, stop anything on the port.
    & cmd.exe /c "`"$(Join-Path $ProjectDir 'install_autostart.bat')`" --uninstall --no-pause" | Out-Null
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match "tray_daemon\.ps1" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $conn = Get-NetTCPConnection -LocalPort 18765 -State Listen -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($conn) { Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue }
}

# 6. Uninstall must actually remove both registrations.
$taskAfter = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$runAfter = (Get-ItemProperty -Path $RunKey -Name $TaskName -ErrorAction SilentlyContinue).$TaskName
Assert (-not $taskAfter) "scheduled task still exists after uninstall"
Assert (-not $runAfter) "HKCU Run value still exists after uninstall: $runAfter"
Write-Host "[ok] uninstall removed task and HKCU Run value"
Write-Host "WINDOWS SMOKE PASSED"
