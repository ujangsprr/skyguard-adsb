# Feniks Flight Radar — Public API Documentation

Dokumentasi resmi untuk mengintegrasikan dan mengimpor data penerbangan *real-time* wilayah udara Indonesia (`Lat -11.0..6.5`, `Lon 95.0..141.0`) dari **Feniks Flight Radar** ke aplikasi atau situs web lain secara otomatis.

- **Akses:** Publik / Terbuka (tanpa API Key, CORS `Access-Control-Allow-Origin: *` aktif)
- **Interactive Swagger UI:** `<BASE_URL>/docs`
- **Interactive ReDoc:** `<BASE_URL>/redoc`
- **OpenAPI JSON Schema:** `<BASE_URL>/openapi.json`

---

## 1. Base URL

| Lingkungan | Base URL |
|---|---|
| Lokal (PC server) | `http://127.0.0.1:8000` |
| Jaringan Lokal (LAN/Wi-Fi) | `http://10.1.31.169:8000` |
| Publik / Internet (HTTPS) | `https://<domain-atau-cloudflare-tunnel-anda>` |

> **Catatan HTTPS:** Jika web penerima berjalan di `https://`, pastikan API ini diakses melalui `https://` (misalnya lewat Cloudflare Tunnel `cloudflared tunnel --url http://127.0.0.1:8000`) atau panggil dari backend web penerima agar tidak terkena pemblokiran *Mixed Content* browser.

---

## 2. Caching & Batas Permintaan (Rate Limit)

- **Tanpa API Key:** semua endpoint dapat langsung dipanggil dengan HTTP `GET`.
- **Cache TTL:** 8 detik di sisi server + perekaman database SQLite otomatis setiap 12 detik.
- **Rate Limit:** 30 request / menit per IP pada `/api/flights` (jika melebihi batas, mengembalikan HTTP `429` dengan header `Retry-After`).
- **Interval polling yang disarankan:** setiap **10–15 detik**.
- Header respons berguna: `X-Cache` (`HIT` / `MISS` / `STALE`) dan `X-RateLimit-Remaining`.

---

## 3. Daftar Endpoint

### 3.1. `GET /api/flights` — Data Pesawat Live Indonesia
Mengambil seluruh pesawat aktif di wilayah udara Indonesia (komersial, perintis/GA, helikopter, dan militer RI/asing).

**Query Parameters (opsional):**

| Parameter | Tipe | Nilai / Contoh | Keterangan |
|---|---|---|---|
| `category` | `string` | `all`, `military`, `military_domestic`, `military_foreign`, `commercial`, `small`, `helicopter` | Filter kategori pesawat |
| `status` | `string` | `all`, `airborne`, `ground` | Filter status terbang / di darat |
| `search` | `string` | `Garuda`, `CGK`, `C208`, `PK-MAE` | Cari berdasarkan callsign, flight, maskapai, rute, tipe, registrasi |
| `force` | `boolean` | `true` / `false` (default `false`) | Minta refresh (tetap dibatasi cooldown minimum 6 detik) |

**Contoh Request:**
```bash
curl "http://10.1.31.169:8000/api/flights?status=airborne"
```

**Contoh Response (`200 OK`):**
```json
{
  "source": "FlightRadar24 LiveFeed gRPC",
  "bounds": {
    "min_lat": -11.0,
    "max_lat": 6.5,
    "min_lon": 95.0,
    "max_lon": 141.0
  },
  "total": 462,
  "airborne_count": 384,
  "ground_count": 78,
  "military_count": 9,
  "foreign_military_count": 3,
  "cached": false,
  "stale": false,
  "cache_age_seconds": 0.0,
  "cache_ttl_seconds": 8.0,
  "updated_at": "2026-12-30T07:40:12.120411+00:00",
  "warning": null,
  "flights": [
    {
      "id": "432e2451",
      "flight_number": "GA141",
      "callsign": "GIA141",
      "airline": "Garuda Indonesia",
      "airline_iata": "GA",
      "airline_icao": "GIA",
      "aircraft_type": "B738",
      "seat_capacity": "~162–189 kursi",
      "seat_capacity_max": 189,
      "registration": "PK-GUI",
      "origin": "BTJ",
      "origin_name": "Banda Aceh (Sultan Iskandar Muda)",
      "destination": "CGK",
      "destination_name": "Jakarta (Soekarno-Hatta)",
      "latitude": 3.7661,
      "longitude": 97.9998,
      "altitude": 39000,
      "speed": 438,
      "speed_kmh": 811,
      "heading": 130,
      "vertical_speed": 0,
      "on_ground": false,
      "squawk": "",
      "data_source": "Terrestrial ADS-B",
      "is_military": false,
      "is_foreign_military": false,
      "military_country": "",
      "category": "commercial",
      "timestamp": 1798616410
    }
  ]
}
```

---

### 3.2. `GET /api/flights/{flight_id}/trail` — Rute / Jejak Penerbangan
Mengambil riwayat titik koordinat kronologis pesawat tertentu dari database SQLite beserta total jarak tempuh (km).

```bash
curl "http://10.1.31.169:8000/api/flights/432e2451/trail"
```

---

### 3.3. `GET /api/military/today` — Log Pesawat Militer Hari Ini (WIB)
Mengambil seluruh pesawat militer yang melintas di Indonesia hari ini (WIB / UTC+7), dibedakan antara **Militer RI** (`domestic`) dan **Militer Asing** (`foreign`).

```bash
curl "http://10.1.31.169:8000/api/military/today?origin=foreign"
```

---

### 3.4. `GET /api/airports` — Daftar 685 Bandara Indonesia
Mengambil data bandara Indonesia dari bandara besar hingga bandara kecil/perintis (termasuk 301 bandara di Papua).

- `types`: `large`, `medium`, `small`, `heliport` (dipisahkan koma)
- `search`: kata kunci nama, IATA, ICAO, kota, atau provinsi

```bash
curl "http://10.1.31.169:8000/api/airports?types=large,small&search=Papua"
```

---

### 3.5. Endpoint Lainnya

| Method & Path | Keterangan |
|---|---|
| `GET /api/trails?ids=id1,id2&limit=200` | Kumpulan jejak rute ringkas dari SQLite |
| `GET /api/db/stats` | Statistik jumlah pesawat, titik rute, dan ukuran SQLite |
| `GET /api/airline-logo/{iata}` | Logo maskapai persegi `36×36` PNG (mis. `/api/airline-logo/GA`) |
| `GET /api/health` | Status kesehatan server, usia cache, dan kondisi upstream |

---

## 4. Contoh Kode Auto-Import untuk Web Lain

### 4.1. JavaScript / Browser (Auto-Polling Tiap 10 Detik)
```javascript
const API_BASE = "http://10.1.31.169:8000";

async function syncFlights() {
  try {
    const res = await fetch(`${API_BASE}/api/flights`);
    if (res.status === 429) {
      console.warn("Rate limited, tunggu", res.headers.get("Retry-After"), "detik");
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    console.log(`[${data.updated_at}] ${data.total} pesawat (${data.foreign_military_count} militer asing)`);

    // Proses atau tampilkan data.flights di web Anda
  } catch (err) {
    console.error("Gagal import data pesawat:", err);
  }
}

syncFlights();
setInterval(syncFlights, 10_000);
```

---

### 4.2. Node.js / Express (Auto-Sync di Backend)
```javascript
const FENIKS_API = "http://10.1.31.169:8000";

async function pullFlights() {
  const res = await fetch(`${FENIKS_API}/api/flights`);
  if (!res.ok) return;
  const data = await res.json();
  console.log(`Synced ${data.total} flights`);
  // Simpan atau teruskan data.flights ke aplikasi Anda
}

pullFlights();
setInterval(pullFlights, 10_000);
```

---

### 4.3. PHP / Laravel
```php
<?php

use Illuminate\Support\Facades\Http;

$response = Http::timeout(15)->get('http://10.1.31.169:8000/api/flights', [
    'status' => 'airborne',
]);

if ($response->successful()) {
    $flights = $response->json('flights');
}
```

---

### 4.4. Python (Worker Auto-Import)
```python
import time
import httpx

API_URL = "http://10.1.31.169:8000/api/flights"

with httpx.Client(timeout=15.0) as client:
    while True:
        r = client.get(API_URL)
        if r.status_code == 200:
            data = r.json()
            print(f"Imported {data['total']} flights (militer: {data['military_count']})")
        elif r.status_code == 429:
            time.sleep(int(r.headers.get("Retry-After", "10")))
            continue
        time.sleep(10)
```
