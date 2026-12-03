@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo [1/2] 首次啟動：建立 Python 虛擬環境並安裝依賴套件...
    python -m venv .venv
    if errorlevel 1 (
        echo 找不到 Python，請先安裝 Python 3.10+ 並勾選 Add to PATH。
        pause
        exit /b 1
    )
    ".venv\Scripts\python.exe" -m pip install --upgrade pip >nul
    ".venv\Scripts\pip.exe" install -r requirements.txt
)

echo [2/2] 啟動 AI Archive Suite 後台伺服器 (http://127.0.0.1:18765)...
".venv\Scripts\python.exe" -m backend.run
pause
