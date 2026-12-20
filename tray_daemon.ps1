# Life Archive Suite — Windows System Tray 24/7 Background Daemon (v3.2.0)
# Runs the local Node.js server hidden, auto-restarts on crash, and monitors maintenance/backup alerts.

param([string]$ProjectDir = "")

$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

if ([string]::IsNullOrWhiteSpace($ProjectDir)) {
    $ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$LogDir = Join-Path $ProjectDir "logs"
if (!(Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir | Out-Null }
$LogFile = Join-Path $LogDir "daemon.log"

$ConfigPath = Join-Path $ProjectDir "config.json"
$Port = 18765
$ApiToken = ""

function Reload-LocalConfig {
    if (Test-Path $ConfigPath) {
        try {
            $cfg = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($cfg.port) { $script:Port = [int]$cfg.port }
            if ($cfg.api_token) { $script:ApiToken = [string]$cfg.api_token }
        } catch {}
    }
}
Reload-LocalConfig
$BaseUrl = "http://127.0.0.1:$Port"

# Prevent duplicate tray instances using a named mutex (fallback to Local\ if Global\ is denied)
$mutexName = "Global\AIArchiveSuiteTrayDaemon_$Port"
$createdNew = $false
$mutex = $null
try {
    $mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
} catch {
    $mutex = $null
}
if (-not $mutex) {
    $mutexName = "Local\AIArchiveSuiteTrayDaemon_$Port"
    try {
        $mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
    } catch {
        $createdNew = $true
    }
}
if (-not $createdNew) {
    exit 0
}

$script:ServerProc = $null
$script:AttachedExternal = $false
$script:Stopping = $false
$script:LastAlertFingerprint = ""
$script:LastAlertNotifiedAt = [DateTime]::MinValue
$script:LastOnThisDayDate = ""

function Write-Log($msg) {
    $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    Add-Content -Path $LogFile -Value "[$ts] $msg" -Encoding UTF8
}

function Test-ArchiveHealth {
    try {
        $h = Invoke-RestMethod -Uri "$BaseUrl/api/health" -Method GET -TimeoutSec 5 -ErrorAction Stop
        return ($h -and $h.status -eq "ok")
    } catch {
        return $false
    }
}

function Get-ListeningServerPid {
    try {
        $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($conn -and $conn.OwningProcess -gt 0) { return [int]$conn.OwningProcess }
    } catch {}
    return 0
}

function Invoke-ArchiveApi($method, $endpoint, $timeoutSec = 20) {
    Reload-LocalConfig
    $headers = @{}
    if ($script:ApiToken) { $headers["X-Archive-Token"] = $script:ApiToken }
    return Invoke-RestMethod -Uri "$BaseUrl$endpoint" -Method $method -Headers $headers -TimeoutSec $timeoutSec
}

# Long-running endpoints (/api/backup/run, /api/backup/verify,
# /api/maintenance/rebuild-verify) only respond after the work finishes,
# which can take minutes on a large archive. Run them in a background
# runspace with a long timeout so the tray menu and watchdog timer are
# never blocked, and report completion via balloon tip when done.
$script:BackgroundOps = New-Object System.Collections.ArrayList

function Start-ArchiveApiBackground($name, $endpoints, $menuItem, $onComplete) {
    Reload-LocalConfig
    $baseUrl = $BaseUrl
    $apiToken = $script:ApiToken
    $ps = [powershell]::Create()
    [void]$ps.AddScript({
        param($BaseUrl, $ApiToken, $Endpoints)
        $results = @()
        foreach ($endpoint in $Endpoints) {
            $headers = @{}
            if ($ApiToken) { $headers["X-Archive-Token"] = $ApiToken }
            $results += Invoke-RestMethod -Uri "$BaseUrl$endpoint" -Method POST -Headers $headers -TimeoutSec 600
        }
        return $results
    }).AddArgument($baseUrl).AddArgument($apiToken).AddArgument($endpoints)
    $handle = $ps.BeginInvoke()
    if ($menuItem) { $menuItem.Enabled = $false }
    [void]$script:BackgroundOps.Add(@{
        Name = $name
        PowerShell = $ps
        Handle = $handle
        MenuItem = $menuItem
        OnComplete = $onComplete
    })
    Write-Log "Background operation started: $name"
}

function Complete-BackgroundOps {
    foreach ($op in @($script:BackgroundOps)) {
        if (-not $op.Handle.IsCompleted) { continue }
        [void]$script:BackgroundOps.Remove($op)
        if ($op.MenuItem) { $op.MenuItem.Enabled = $true }
        try {
            $results = @($op.PowerShell.EndInvoke($op.Handle))
            if ($op.PowerShell.HadErrors -and $results.Count -eq 0) {
                $errText = ($op.PowerShell.Streams.Error | Select-Object -First 1).Exception.Message
                throw $errText
            }
            & $op.OnComplete $results $null
            Write-Log "Background operation finished: $($op.Name)"
        } catch {
            & $op.OnComplete $null $_.Exception.Message
            Write-Log "Background operation failed: $($op.Name): $($_.Exception.Message)"
        } finally {
            $op.PowerShell.Dispose()
        }
    }
}

function Start-ArchiveServer {
    $script:Stopping = $false
    if ($script:ServerProc -and -not $script:ServerProc.HasExited) { return }
    if (Test-ArchiveHealth) {
        $script:AttachedExternal = $true
        Write-Log "Detected running Life Archive Suite server on $BaseUrl; attached tray monitor."
        return
    }
    $script:AttachedExternal = $false
    Write-Log "Starting Life Archive Suite Node.js server on $BaseUrl ..."
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "cmd.exe"
    $psi.Arguments = "/c npm start >> `"$LogFile`" 2>&1"
    $psi.WorkingDirectory = $ProjectDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $script:ServerProc = [System.Diagnostics.Process]::Start($psi)
}

function Stop-RunningServerProcess {
    # Ask the server to shut down gracefully first (POST /api/shutdown
    # with the API token) so in-flight writes finish and the DB closes
    # cleanly; only fall back to taskkill /F if it does not stop.
    $script:Stopping = $true
    $stoppedGracefully = $false
    if (Test-ArchiveHealth) {
        try {
            Invoke-ArchiveApi "POST" "/api/shutdown" 5 | Out-Null
        } catch {}
        $deadline = (Get-Date).AddSeconds(8)
        while ((Get-Date) -lt $deadline) {
            $procExited = (-not $script:ServerProc) -or $script:ServerProc.HasExited
            if ($procExited -and -not (Test-ArchiveHealth)) {
                $stoppedGracefully = $true
                break
            }
            if ($script:AttachedExternal -and -not (Test-ArchiveHealth)) {
                $stoppedGracefully = $true
                break
            }
            Start-Sleep -Milliseconds 400
        }
        if ($stoppedGracefully) {
            Write-Log "Life Archive Suite server shut down gracefully."
        }
    }
    if (-not $stoppedGracefully) {
        if ($script:ServerProc -and -not $script:ServerProc.HasExited) {
            Write-Log "Graceful shutdown did not take effect; force-killing server process tree."
            try {
                & taskkill /PID $script:ServerProc.Id /T /F | Out-Null
            } catch {}
        } elseif ($script:AttachedExternal) {
            $extPid = Get-ListeningServerPid
            if ($extPid -gt 0) {
                Write-Log "Graceful shutdown did not take effect; force-killing attached server PID $extPid."
                try {
                    & taskkill /PID $extPid /T /F | Out-Null
                } catch {}
            }
        }
    }
    $script:ServerProc = $null
    $script:AttachedExternal = $false
}

function Stop-ArchiveServer {
    $script:Stopping = $true
    Stop-RunningServerProcess
    Write-Log "Life Archive Suite server stopped by user."
}

function Check-MaintenanceAlerts {
    try {
        $status = Invoke-ArchiveApi "GET" "/api/maintenance/status"
        if (-not $status) { return }

        # U2: Optional daily On This Day notification (default disabled)
        if ($status.on_this_day_tray_notify -eq $true) {
            $todayKey = (Get-Date).ToString("yyyy-MM-dd")
            if ($script:LastOnThisDayDate -ne $todayKey) {
                $script:LastOnThisDayDate = $todayKey
                try {
                    $otd = Invoke-ArchiveApi "GET" "/api/memories/on-this-day"
                    if ($otd -and $otd.years -and $otd.years.Count -gt 0) {
                        $firstYr = $otd.years[0]
                        $tray.ShowBalloonTip(7000, "那年今天（$($firstYr.years_ago) 年前的今天）", "你在 $($firstYr.year) 年的今天留下 $($firstYr.conversation_count) 篇對話，雙擊系統匣開啟查看。", [System.Windows.Forms.ToolTipIcon]::Info)
                    }
                } catch {}
            }
        }

        if (-not $status.alerts) { return }
        $important = @($status.alerts | Where-Object { $_.severity -eq "critical" -or $_.severity -eq "warning" })
        if ($important.Count -eq 0) {
            $script:LastAlertFingerprint = ""
            $script:LastAlertNotifiedAt = [DateTime]::MinValue
            return
        }

        $renotifyHours = 24
        if ($status.alert_renotify_hours -and [int]$status.alert_renotify_hours -ge 1) {
            $renotifyHours = [int]$status.alert_renotify_hours
        }
        $fp = ($important | ForEach-Object { $_.code + ":" + $_.title }) -join "|"
        $elapsedHours = ([DateTime]::UtcNow - $script:LastAlertNotifiedAt).TotalHours
        if ($fp -eq $script:LastAlertFingerprint -and $elapsedHours -lt $renotifyHours) { return }

        $script:LastAlertFingerprint = $fp
        $script:LastAlertNotifiedAt = [DateTime]::UtcNow

        $criticals = @($important | Where-Object { $_.severity -eq "critical" })
        $warnings = @($important | Where-Object { $_.severity -eq "warning" })
        $hasCritical = $criticals.Count -gt 0
        $iconType = if ($hasCritical) { [System.Windows.Forms.ToolTipIcon]::Error } else { [System.Windows.Forms.ToolTipIcon]::Warning }

        if ($hasCritical) {
            $critTitles = ($criticals | ForEach-Object { "• " + $_.title }) -join "`n"
            $warnSuffix = if ($warnings.Count -gt 0) { "`n（另有 $($warnings.Count) 項警告，請開儀表板處理）" } else { "" }
            $tray.ShowBalloonTip(10000, "Life Archive 重大警示（共 $($criticals.Count) 項）", "$critTitles$warnSuffix", $iconType)
            Write-Log "Critical maintenance alerts surfaced ($($criticals.Count)): $(($criticals | ForEach-Object { $_.code }) -join ', ')"
        } else {
            $first = $warnings[0]
            $extra = if ($warnings.Count -gt 1) { "（另有 $($warnings.Count - 1) 項提醒，請開儀表板查看）" } else { "" }
            $tray.ShowBalloonTip(8000, "Life Archive 維護警示：$($first.title)", "$($first.detail)$extra", $iconType)
            Write-Log "Warning maintenance alert surfaced: $($first.code) - $($first.title)"
        }
    } catch {
        # Server may still be starting up
    }
}

# Build NotifyIcon
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = [System.Drawing.SystemIcons]::Application
$tray.Text = "Life Archive Suite v3.2.0 終身封存背景運行中 ($BaseUrl)"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$itemOpen = $menu.Items.Add("開啟本機封存儀表板")
$itemOpen.Add_Click({ Start-Process $BaseUrl })

$itemBackup = $menu.Items.Add("立即執行異地備份")
$itemBackup.Add_Click({
    $tray.ShowBalloonTip(3000, "Life Archive 異地備份執行中", "備份在背景執行，完成後會再通知（封存越大耗時越久）。", [System.Windows.Forms.ToolTipIcon]::Info)
    Start-ArchiveApiBackground "backup-run" @("/api/backup/run") $itemBackup {
        param($results, $errorMessage)
        if ($errorMessage) {
            $tray.ShowBalloonTip(5000, "Life Archive 異地備份失敗", "$errorMessage", [System.Windows.Forms.ToolTipIcon]::Error)
        } elseif ($results[0].ok) {
            $tray.ShowBalloonTip(4000, "Life Archive 異地備份完成", "已成功同步所有異地備份目標與 SHA-256 清單。", [System.Windows.Forms.ToolTipIcon]::Info)
        } else {
            $tray.ShowBalloonTip(6000, "Life Archive 異地備份失敗", "部分或全部備份目標失敗，請開啟儀表板「封存維護中心」檢視。", [System.Windows.Forms.ToolTipIcon]::Error)
        }
    }
})

$itemVerify = $menu.Items.Add("立即校驗所有副本與重建驗證")
$itemVerify.Add_Click({
    $tray.ShowBalloonTip(3000, "Life Archive 校驗執行中", "副本校驗與重建驗證在背景執行，完成後會再通知。", [System.Windows.Forms.ToolTipIcon]::Info)
    Start-ArchiveApiBackground "verify" @("/api/backup/verify", "/api/maintenance/rebuild-verify") $itemVerify {
        param($results, $errorMessage)
        if ($errorMessage) {
            $tray.ShowBalloonTip(5000, "Life Archive 校驗執行錯誤", "$errorMessage", [System.Windows.Forms.ToolTipIcon]::Error)
        } elseif ($results[0].ok -and $results[1].ok) {
            $tray.ShowBalloonTip(4500, "Life Archive 校驗全部通過", "異地副本 SHA-256 與資料庫重建驗證均正常。", [System.Windows.Forms.ToolTipIcon]::Info)
        } else {
            $tray.ShowBalloonTip(7000, "Life Archive 校驗發現異常", "請立即開啟儀表板「封存維護中心」檢視詳細異常清單！", [System.Windows.Forms.ToolTipIcon]::Error)
        }
    }
})

$itemLog = $menu.Items.Add("開啟執行日誌 (daemon.log)")
$itemLog.Add_Click({ if (Test-Path $LogFile) { Start-Process notepad.exe $LogFile } })

$itemRestart = $menu.Items.Add("重新啟動背景服務")
$itemRestart.Add_Click({
    Write-Log "Manual restart requested."
    Stop-RunningServerProcess
    Start-Sleep -Milliseconds 600
    Start-ArchiveServer
    $tray.ShowBalloonTip(2500, "Life Archive Suite", "背景封存服務已重新啟動。", [System.Windows.Forms.ToolTipIcon]::Info)
})

$menu.Items.Add("-") | Out-Null

$itemExit = $menu.Items.Add("結束並停止封存服務")
$itemExit.Add_Click({
    Stop-ArchiveServer
    $tray.Visible = $false
    $tray.Dispose()
    [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Start-Process $BaseUrl })

# Start server immediately
Start-ArchiveServer
$tray.ShowBalloonTip(3000, "Life Archive Suite v3.2.0 已於背景啟動", "24/7 終身封存與自動維護排程運行中，雙擊系統匣圖示開啟儀表板。", [System.Windows.Forms.ToolTipIcon]::Info)

# Health watchdog timer (auto-restart if Node crashes)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 15000
$timer.Add_Tick({
    if (-not $script:Stopping) {
        if ($script:AttachedExternal) {
            if (-not (Test-ArchiveHealth)) {
                Write-Log "Attached external server stopped responding. Starting managed server..."
                $script:AttachedExternal = $false
                Start-ArchiveServer
            }
        } elseif (-not $script:ServerProc -or $script:ServerProc.HasExited) {
            Write-Log "Server process exited unexpectedly. Auto-restarting..."
            Start-ArchiveServer
        }
    }
})
$timer.Start()

# Maintenance & alert polling timer (every 10 minutes + initial check after 25s)
$alertInitTimer = New-Object System.Windows.Forms.Timer
$alertInitTimer.Interval = 25000
$alertInitTimer.Add_Tick({
    $alertInitTimer.Stop()
    Check-MaintenanceAlerts
})
$alertInitTimer.Start()

$alertTimer = New-Object System.Windows.Forms.Timer
$alertTimer.Interval = 600000
$alertTimer.Add_Tick({
    if (-not $script:Stopping) {
        Check-MaintenanceAlerts
    }
})
$alertTimer.Start()

# Poll background long-running operations for completion
$bgOpsTimer = New-Object System.Windows.Forms.Timer
$bgOpsTimer.Interval = 2000
$bgOpsTimer.Add_Tick({ Complete-BackgroundOps })
$bgOpsTimer.Start()

[System.Windows.Forms.Application]::Run()
$mutex.ReleaseMutex()
$mutex.Dispose()
