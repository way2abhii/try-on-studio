#!/usr/bin/env sh
set -e
cd "$(dirname "$0")"
[ -d .venv ] || python3 -m venv .venv
.venv/bin/pip install -q -r requirements.txt
echo "Open http://localhost:8000"
.venv/bin/python -m uvicorn backend.main:app --port 8000
