@echo off
chcp 65001 >nul
cd /d "%~dp0"

set TASK_NAME=AIArchiveSuiteDaemon
set TARGET_VBS=%~dp0start_tray.vbs

if /I "%~1"=="--uninstall" goto :uninstall
if /I "%~1"=="--headless" set TARGET_VBS=%~dp0start_background.vbs

if not exist "%TARGET_VBS%" (
  echo [ERROR] 找不到啟動腳本：%TARGET_VBS%
  echo 請確認已完整下載專案檔案（含 start_tray.vbs 與 start_background.vbs）。
  pause
  exit /b 1
)

echo ====================================================================
echo   AI Archive Suite — 登錄 Windows 開機自啟 + 系統匣常駐 (Task Scheduler)
echo ====================================================================
schtasks /Create /TN "%TASK_NAME%" /SC ONLOGON /RL LIMITED /TR "wscript.exe \"%TARGET_VBS%\"" /F
if errorlevel 1 (
  echo [ERROR] 建立排程失敗，請確認 Windows 工作排程器權限。
  pause
  exit /b 1
)
echo [OK] 已登錄開機常駐任務：%TASK_NAME%
echo 啟動腳本：%TARGET_VBS%
echo 立即在系統匣背景啟動中...
start "" wscript.exe "%TARGET_VBS%"
echo 若日後要取消開機自啟，請執行：install_autostart.bat --uninstall
echo 若只需無圖示純背景模式，請執行：install_autostart.bat --headless
pause
exit /b 0

:uninstall
schtasks /Delete /TN "%TASK_NAME%" /F
if errorlevel 1 (
  echo [WARN] 找不到任務 %TASK_NAME% 或移除失敗。
) else (
  echo [OK] 已移除開機常駐任務：%TASK_NAME%
)
pause
exit /b 0
