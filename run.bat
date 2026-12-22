@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe python -m venv .venv || goto :error
.venv\Scripts\python.exe -m pip install -q -r requirements.txt || goto :error
echo.
echo Open http://localhost:8000 in Chrome or Edge. Press Ctrl+C to stop.
.venv\Scripts\python.exe -m uvicorn backend.main:app --port 8000
:error
pause
