# AI Archive Suite — Windows System Tray Companion (Zero-Dependency PowerShell + .NET WinForms)
# Runs the local Node.js archive daemon hidden in the background with automatic crash recovery
# and provides a Windows notification-area tray icon for 24/7 resident archiving.

param(
  [string]$ProjectDir = $PSScriptRoot
)

$ErrorActionPreference = "SilentlyContinue"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Single-instance guard
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\AIArchiveSuiteTrayMutex", [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

Set-Location $ProjectDir

# Read host/port/archive_dir from config.json if present
$hostAddr = "127.0.0.1"
$portNum = 18765
$archiveDir = Join-Path $ProjectDir "AI_Archive"
$cfgPath = Join-Path $ProjectDir "config.json"
if (Test-Path $cfgPath) {
  try {
    $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.host) { $hostAddr = [string]$cfg.host }
    if ($cfg.port) { $portNum = [int]$cfg.port }
    if ($cfg.archive_dir) { $archiveDir = [string]$cfg.archive_dir }
  } catch {}
}

$dashboardUrl = "http://${hostAddr}:${portNum}"
$logFile = Join-Path $ProjectDir "daemon.log"
$script:daemonProc = $null
$script:shuttingDown = $false

function Start-ArchiveDaemon {
  if ($script:daemonProc -and -not $script:daemonProc.HasExited) {
    return
  }
  $npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue)
  $filePath = if ($npmCmd) { $npmCmd.Source } else { "cmd.exe" }
  $arguments = if ($npmCmd) { "start" } else { "/c npm start" }

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $filePath
  $psi.Arguments = $arguments
  $psi.WorkingDirectory = $ProjectDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true

  try {
    $proc = [System.Diagnostics.Process]::Start($psi)
    $script:daemonProc = $proc
    $proc.BeginOutputReadLine()
    $proc.BeginErrorReadLine()
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      "無法啟動 AI Archive Suite 後台，請確認已安裝 Node.js 22.13+ 與執行過 npm install。",
      "AI Archive Suite",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  }
}

function Stop-ArchiveDaemon {
  if ($script:daemonProc -and -not $script:daemonProc.HasExited) {
    try {
      # Terminate process tree cleanly on Windows
      Start-Process -FilePath "taskkill.exe" -ArgumentList "/PID $($script:daemonProc.Id) /T /F" -WindowStyle Hidden -Wait
    } catch {}
  }
  $script:daemonProc = $null
}

# Build tray icon (use extension icon if available, otherwise draw a crisp blue badge icon)
function Get-TrayIcon {
  $pngPath = Join-Path $ProjectDir "chrome_extension\icons\icon48.png"
  if (Test-Path $pngPath) {
    try {
      $bmp = New-Object System.Drawing.Bitmap($pngPath)
      return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    } catch {}
  }
  return [System.Drawing.SystemIcons]::Application
}

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Icon = Get-TrayIcon
$notifyIcon.Text = "AI Archive Suite ($dashboardUrl)"
$notifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$itemOpen = New-Object System.Windows.Forms.ToolStripMenuItem("開啟儀表板 ($dashboardUrl)")
$itemOpen.Add_Click({ Start-Process $dashboardUrl })

$itemFolder = New-Object System.Windows.Forms.ToolStripMenuItem("開啟封存資料夾 (AI_Archive)")
$itemFolder.Add_Click({
  if (-not (Test-Path $archiveDir)) { New-Item -ItemType Directory -Path $archiveDir -Force | Out-Null }
  Start-Process explorer.exe $archiveDir
})

$itemRestart = New-Object System.Windows.Forms.ToolStripMenuItem("重啟本機後台服務")
$itemRestart.Add_Click({
  Stop-ArchiveDaemon
  Start-Sleep -Milliseconds 400
  Start-ArchiveDaemon
  $notifyIcon.ShowBalloonTip(2000, "AI Archive Suite", "本機後台服務已重新啟動。", [System.Windows.Forms.ToolTipIcon]::Info)
})

$itemExit = New-Object System.Windows.Forms.ToolStripMenuItem("停止後台並離開")
$itemExit.Add_Click({
  $script:shuttingDown = $true
  Stop-ArchiveDaemon
  $notifyIcon.Visible = $false
  $notifyIcon.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$menu.Items.Add($itemOpen) | Out-Null
$menu.Items.Add($itemFolder) | Out-Null
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
$menu.Items.Add($itemRestart) | Out-Null
$menu.Items.Add($itemExit) | Out-Null

$notifyIcon.ContextMenuStrip = $menu
$notifyIcon.Add_DoubleClick({ Start-Process $dashboardUrl })

# Watchdog timer: restart Node daemon if it unexpectedly exits
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 10000
$timer.Add_Tick({
  if (-not $script:shuttingDown) {
    if (-not $script:daemonProc -or $script:daemonProc.HasExited) {
      Start-ArchiveDaemon
    }
  }
})
$timer.Start()

Start-ArchiveDaemon
$notifyIcon.ShowBalloonTip(2500, "AI Archive Suite 運行中", "24 小時背景封存已啟動：$dashboardUrl", [System.Windows.Forms.ToolTipIcon]::Info)

[System.Windows.Forms.Application]::Run()

$timer.Stop()
Stop-ArchiveDaemon
$mutex.ReleaseMutex()
$mutex.Dispose()
