@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==================================================
echo   Life Archive Suite — Local Daemon (127.0.0.1:18765)
echo ==================================================

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 22.16+ is required for built-in node:sqlite with FTS5. Please install from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm install
)

echo Starting Life Archive Suite on http://127.0.0.1:18765 ...
echo Press Ctrl+C to stop.
call npm start
pause
