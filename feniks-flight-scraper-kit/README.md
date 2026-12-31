# Feniks Flight Radar — Scraper & Integration Kit

Paket lengkap kode scraping data penerbangan *real-time* wilayah udara Indonesia (`Lat -11.0..6.5`, `Lon 95.0..141.0`) siap diintegrasikan ke website atau aplikasi lain.

### Fitur yang Termasuk
- **Live Flight Scraper (gRPC `LiveFeed` + fallback `FlightRadarAPI`)**: menangkap pesawat komersial, perintis/kecil Papua (`C208`, `DHC6`, `K100`, `PC6T`), helikopter, dan pesawat militer dari seluruh 11 sumber radar (ADS-B, Space-based ADS-B, Estimated, MLAT, Satellite, Spidertracks, dll.).
- **Klasifikasi Militer RI vs Militer Asing** + log harian (`/api/military/today`).
- **Database SQLite Otomatis** (`data/flights.db` dibuat otomatis saat jalan) untuk menyimpan riwayat rute pesawat (`/api/flights/{id}/trail`).
- **685 Bandara Indonesia** (`data/airports_indonesia.json`), termasuk 301 bandara perintis Papua.
- **Estimasi Kapasitas Penumpang** berdasarkan tipe pesawat & **Logo Maskapai** ter-cache lokal.
- **Dashboard Web Lengkap** (Leaflet.js, UI operasional *dark matte*) siap pakai atau di-*embed*.

---

## Isi Folder

```text
feniks-flight-scraper-kit/
├── backend/
│   ├── __init__.py
│   ├── main.py          # Server FastAPI + REST API endpoints (CORS terbuka)
│   ├── scraper.py       # Mesin scraping FlightRadar24 + cache + rate-limit
│   ├── database.py      # Penyimpanan SQLite rute pesawat & bandara
│   └── models.py        # Skema data JSON (Pydantic)
├── frontend/
│   ├── index.html       # Dashboard peta radar penuh
│   ├── styles.css
│   └── app.js
├── data/
│   └── airports_indonesia.json  # 685 bandara Indonesia
├── examples/
│   └── embed-widget.html        # Contoh web lain yang mengimpor data API ini
├── requirements.txt             # Dependensi Python
├── start_server.bat             # Jalankan cepat di Windows (double-click)
├── start_server.sh              # Jalankan cepat di Linux / macOS
├── API_DOCUMENTATION.md         # Dokumentasi lengkap seluruh endpoint
└── README.md                    # Panduan ini
```

---

## Prasyarat
- **Python 3.10 atau lebih baru** (disarankan Python 3.11–3.13)
- Koneksi internet untuk mengakses feed FlightRadar24

---

## Cara Menjalankan Server Scraper (2 Menit)

### Opsi A — Otomatis (Paling Mudah)
- **Windows:** klik dua kali file `start_server.bat` (otomatis membuat `.venv`, install paket, lalu menjalankan server di port `8000`).
- **Linux / macOS:**
  ```bash
  chmod +x start_server.sh
  ./start_server.sh
  ```

### Opsi B — Manual lewat Terminal
```bash
python -m venv .venv

# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# Linux / macOS:
# source .venv/bin/activate

pip install -r requirements.txt
uvicorn backend.main:app --host 0.0.0.0 --port 8000
```

Setelah berjalan:
- **Dashboard Radar:** `http://localhost:8000`
- **Endpoint JSON Pesawat Live:** `http://localhost:8000/api/flights`
- **Dokumentasi Swagger Interaktif:** `http://localhost:8000/docs`

---

## Cara Menambahkan ke Website Lain

Pilih metode yang paling sesuai dengan arsitektur web Anda:

### Metode 1 — Ambil Data JSON via API (Untuk Web Apa Saja: React, Vue, Next.js, PHP/Laravel, Node.js, HTML)
Jalankan folder ini sebagai layanan API (misal di port `8000` atau subdomain `https://radar-api.domainanda.com`), lalu panggil dari web Anda:

```javascript
// Contoh JavaScript (auto-refresh tiap 10 detik)
const RADAR_API = "http://localhost:8000"; // ganti dengan URL server Anda

async function loadFlights() {
  const res = await fetch(`${RADAR_API}/api/flights`);
  const data = await res.json();
  console.log("Total pesawat:", data.total);
  console.log("Daftar pesawat:", data.flights);
}

loadFlights();
setInterval(loadFlights, 10000);
```

Contoh lengkap bisa langsung dibuka di file `examples/embed-widget.html`.

---

### Metode 2 — Tanamkan Peta Radar Langsung dengan `<iframe>` (1 Baris Kode)
Jika ingin langsung menampilkan peta **Feniks Flight Radar** secara utuh di dalam halaman website lain (WordPress, Laravel Blade, React, HTML biasa):

```html
<iframe
  src="http://localhost:8000"
  style="width: 100%; height: 700px; border: 1px solid #222228; border-radius: 6px;"
  title="Feniks Flight Radar"
  loading="lazy">
</iframe>
```
*(Ganti `http://localhost:8000` dengan domain/IP publik tempat Anda menjalankan server ini.)*

---

### Metode 3 — Import Langsung ke Proyek Python (FastAPI / Flask / Django)
Salin folder `backend/` dan `data/airports_indonesia.json` ke dalam proyek Python Anda, pasang paket dari `requirements.txt`, lalu panggil `FlightRadarService` secara langsung:

```python
import asyncio
from backend.scraper import FlightRadarService

service = FlightRadarService()

async def main():
    # Ambil semua pesawat aktif di wilayah udara Indonesia
    response, cache_status = await service.get_flights()
    print(f"Total: {response.total} pesawat (Militer Asing: {response.foreign_military_count})")

    for flight in response.flights[:5]:
        print(
            flight.callsign,
            flight.airline,
            flight.aircraft_type,
            f"{flight.origin}->{flight.destination}",
            f"{flight.altitude} ft",
            flight.seat_capacity,
        )

    await service.close()

asyncio.run(main())
```

---

### Metode 4 — Deploy Online dengan HTTPS (Cloudflare Tunnel / VPS)
Jika web penerima sudah menggunakan `https://`:
1. **Uji cepat tanpa VPS:** jalankan `cloudflared tunnel --url http://127.0.0.1:8000` → gunakan URL `https://....trycloudflare.com` sebagai `RADAR_API`.
2. **Produksi 24 jam di VPS Ubuntu/Linux:** jalankan `uvicorn backend.main:app --host 127.0.0.1 --port 8000` menggunakan `systemd` di balik Nginx/Caddy dengan SSL (Let's Encrypt).

---

## Referensi Endpoint Lengkap
Lihat [API_DOCUMENTATION.md](API_DOCUMENTATION.md) atau buka `/docs` saat server aktif.
