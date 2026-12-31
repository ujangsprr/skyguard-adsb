#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

echo "============================================"
echo "  Feniks Flight Radar - Scraper Server"
echo "============================================"

PYTHON_BIN=""
for candidate in python3.12 /opt/homebrew/bin/python3.12 python3.11 /opt/homebrew/bin/python3.11 python3.10 /opt/homebrew/bin/python3.10 python3; do
  if command -v "$candidate" >/dev/null 2>&1; then
    PYTHON_BIN="$candidate"
    break
  fi
done

if [ ! -f ".venv/bin/python" ]; then
  echo "[1/3] Membuat virtual environment Python ($PYTHON_BIN)..."
  "$PYTHON_BIN" -m venv .venv
fi

if [ ! -f ".venv/bin/uvicorn" ]; then
  echo "[2/3] Memasang dependensi dari requirements.txt..."
  .venv/bin/pip install --upgrade pip
  .venv/bin/pip install -r requirements.txt
fi

echo "[3/3] Menjalankan server di http://0.0.0.0:8000 ..."
echo "      Dashboard : http://127.0.0.1:8000"
echo "      API Docs  : http://127.0.0.1:8000/docs"
echo "      API JSON  : http://127.0.0.1:8000/api/flights"
exec .venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port 8000
