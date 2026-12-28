@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
set "PYTHONUTF8=1"
echo === Telegram messages and attachments backup ===

if exist ".venv\Scripts\python.exe" goto :dependencies
python -c "import sys; assert sys.version_info >= (3,10)" >nul 2>nul
if not errorlevel 1 (
    python -m venv .venv
    goto :check_venv
)
py -3 -c "import sys; assert sys.version_info >= (3,10)" >nul 2>nul
if not errorlevel 1 (
    py -3 -m venv .venv
    goto :check_venv
)
echo Python 3.10 or newer is required. Install from https://www.python.org/downloads/windows/
goto :failed

:check_venv
if errorlevel 1 goto :failed
if not exist ".venv\Scripts\python.exe" goto :failed

:dependencies
".venv\Scripts\python.exe" -c "import telethon, sys; assert telethon.__version__ == '1.46.0'; sys.version_info < (3,11) or __import__('cryptg')" >nul 2>nul
if errorlevel 1 (
    ".venv\Scripts\python.exe" -m pip install -r requirements.txt
    if errorlevel 1 goto :failed
)
".venv\Scripts\python.exe" telegram_drive_backup.py %*
set "BACKUP_RESULT=%errorlevel%"
pause
exit /b %BACKUP_RESULT%

:failed
echo Setup failed. Check the error above.
pause
exit /b 1
