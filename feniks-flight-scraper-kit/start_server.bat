@echo off
setlocal
cd /d "%~dp0"

echo ============================================
echo   Feniks Flight Radar - Scraper Server
echo ============================================

if not exist ".venv\Scripts\python.exe" (
    echo [1/3] Membuat virtual environment Python...
    python -m venv .venv
    if errorlevel 1 (
        echo ERROR: Python tidak ditemukan. Pastikan Python 3.10+ sudah terpasang.
        pause
        exit /b 1
    )
    echo [2/3] Memasang dependensi dari requirements.txt...
    .venv\Scripts\pip install -r requirements.txt
    if errorlevel 1 (
        echo ERROR: Gagal memasang dependensi.
        pause
        exit /b 1
    )
) else (
    echo [OK] Virtual environment sudah siap.
)

echo [3/3] Menjalankan server di http://0.0.0.0:8000 ...
echo       Dashboard : http://127.0.0.1:8000
echo       API Docs  : http://127.0.0.1:8000/docs
echo       API JSON  : http://127.0.0.1:8000/api/flights
echo.
.venv\Scripts\uvicorn backend.main:app --host 0.0.0.0 --port 8000
pause
