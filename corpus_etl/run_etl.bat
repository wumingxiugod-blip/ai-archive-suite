@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在執行統一離線語料庫清洗與去重...
python build_corpus.py
if errorlevel 1 (
    echo 執行失敗，請確認已安裝 Python 3.10+ 並加入 PATH。
)
pause
