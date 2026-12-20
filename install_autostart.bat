@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "TASK_NAME=AIArchiveSuiteDaemon"
set "TARGET_VBS=%~dp0start_tray.vbs"
set "NO_PAUSE="
set "DO_UNINSTALL="
set "IS_HEADLESS="

rem NOTE: no parenthesized blocks around path expansions anywhere below.
rem If the project folder name contains ")" (e.g. "ai-archive-suite-main (1)"),
rem expanding %TARGET_VBS% or %~dp0 inside a (...) block would close the
rem block early and break the script. All branching uses goto instead.

:parse_args
if "%~1"=="" goto :args_done
if /I "%~1"=="--uninstall" set "DO_UNINSTALL=1"
if /I "%~1"=="--headless" goto :arg_headless
if /I "%~1"=="--no-pause" set "NO_PAUSE=1"
shift
goto :parse_args

:arg_headless
set "TARGET_VBS=%~dp0start_background.vbs"
set "IS_HEADLESS=1"
shift
goto :parse_args

:args_done
if defined DO_UNINSTALL goto :uninstall
if not exist "%TARGET_VBS%" goto :missing_script

echo ====================================================================
echo   Life Archive Suite — 登錄 Windows 開機自啟 + 系統匣常駐 (Task Scheduler)
echo ====================================================================

set "AI_ARCHIVE_TASK_NAME=%TASK_NAME%"
set "AI_ARCHIVE_TARGET_VBS=%TARGET_VBS%"
set "INSTALL_MODE=TaskScheduler"

powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $u=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name; $act=New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ([char]34 + $env:AI_ARCHIVE_TARGET_VBS + [char]34); $trg=New-ScheduledTaskTrigger -AtLogOn -User $u; $pri=New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited; $set=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew; Register-ScheduledTask -TaskName $env:AI_ARCHIVE_TASK_NAME -Action $act -Trigger $trg -Principal $pri -Settings $set -Force | Out-Null" >nul 2>nul
if errorlevel 1 goto :hkcu_fallback

reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "%TASK_NAME%" /f >nul 2>nul
goto :install_done

:hkcu_fallback
echo [WARN] 工作排程器登錄未成功，改用目前使用者登入啟動登錄機碼 ^(HKCU Run^) ...
rem Write the Run value via PowerShell + $env: so paths containing spaces,
rem quotes or ")" never pass through cmd.exe quoting.
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $value = 'wscript.exe ' + [char]34 + $env:AI_ARCHIVE_TARGET_VBS + [char]34; New-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name $env:AI_ARCHIVE_TASK_NAME -Value $value -PropertyType String -Force | Out-Null" >nul 2>nul
if errorlevel 1 goto :install_failed
set "INSTALL_MODE=HKCU Run"
goto :install_done

:install_failed
echo [ERROR] 建立排程失敗，請確認 Windows 工作排程器或使用者登錄機碼權限。
goto :fail

:missing_script
echo [ERROR] 找不到啟動腳本：%TARGET_VBS%
echo 請確認已完整下載專案檔案（含 start_tray.vbs 與 start_background.vbs）。
goto :fail

:install_done
echo [OK] 已登錄開機常駐任務：%TASK_NAME% (%INSTALL_MODE%)
echo 啟動腳本：%TARGET_VBS%
if defined IS_HEADLESS goto :start_headless_msg
echo 立即在系統匣背景啟動中...
goto :start_now

:start_headless_msg
echo 立即在純背景模式啟動中...

:start_now
if /I not "%INSTALL_MODE%"=="TaskScheduler" goto :start_direct
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-ScheduledTask -TaskName $env:AI_ARCHIVE_TASK_NAME" >nul 2>nul
if not errorlevel 1 goto :finish
:start_direct
start "" wscript.exe "%TARGET_VBS%"

:finish
echo 若日後要取消開機自啟，請執行：install_autostart.bat --uninstall
echo 若只需無圖示純背景模式，請執行：install_autostart.bat --headless
if not defined NO_PAUSE pause
exit /b 0

:uninstall
set "REMOVED="
set "AI_ARCHIVE_TASK_NAME=%TASK_NAME%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "if (Get-ScheduledTask -TaskName $env:AI_ARCHIVE_TASK_NAME -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $env:AI_ARCHIVE_TASK_NAME -Confirm:$false -ErrorAction Stop; exit 0 } else { exit 1 }" >nul 2>nul
if not errorlevel 1 set "REMOVED=1"
schtasks /Delete /TN "%TASK_NAME%" /F >nul 2>nul
if not errorlevel 1 set "REMOVED=1"
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "%TASK_NAME%" /f >nul 2>nul
if not errorlevel 1 set "REMOVED=1"
if defined REMOVED goto :uninstall_ok
echo [WARN] 找不到任務 %TASK_NAME% 或移除失敗。
goto :uninstall_done

:uninstall_ok
echo [OK] 已移除開機常駐任務：%TASK_NAME%

:uninstall_done
if not defined NO_PAUSE pause
exit /b 0

:fail
if not defined NO_PAUSE pause
exit /b 1
