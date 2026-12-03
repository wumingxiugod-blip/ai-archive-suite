@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist ".venv\Scripts\pythonw.exe" (
    echo 請先執行一次 start_daemon.bat 完成首次環境安裝！
    pause
    exit /b 1
)

set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP_DIR%\AI_Archive_Suite.lnk"
set "TARGET=%~dp0start_background.vbs"

powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%SHORTCUT%'); $s.TargetPath = '%TARGET%'; $s.WorkingDirectory = '%~dp0'; $s.Save()"

echo 已成功加入 Windows 開機自動啟動（靜默常駐於系統匣）！
echo 捷徑位置：%SHORTCUT%
pause
