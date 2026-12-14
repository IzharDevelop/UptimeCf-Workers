&lt;div align=&quot;center&quot;&gt;

# UptimeCF Workers

**Self-Hosted Uptime Monitor berbasis Cloudflare Workers + Cloudflare D1 (Free Tier)**  
Satu file `worker.js` — tanpa server, tanpa biaya bulanan, siap deploy sekali klik.

[Deploy to Cloudflare Workers](https://www.google.com/search?q=https%3A%2F%2Fdeploy.workers.cloudflare.com%2F%3Furl%3Dhttps%3A%2F%2Fgithub.com%2FIzharDevelop%2FUptimeCf-Workers)






&lt;/div&gt;

> [!TIP]
> **Pemisahan Akses Otomatis:** Pengunjung di `/` hanya melihat status uptime (*read-only*), sedangkan pengelolaan server dan penambahan monitor tersembunyi di `/pages-admin`.

---

## Arsitektur Sistem

```mermaid
flowchart LR
    U["Pengunjung (/)"] -->|"Read-Only Status"| W["Cloudflare Worker (worker.js)"]
    A["Admin (/pages-admin)"] -->|"Bearer ADMIN_SECRET"| W
    C["Cron Trigger (*/5 * * * *)"] -->|"Parallel fetch()"| W
    W -->|"Batch SQL + Auto Schema"| D["Cloudflare D1 (uptime-db)"]
    W -->|"Alert UP <-> DOWN"| T["Telegram Bot API"]
```

---

## Eksplorasi Fitur Interaktif

&lt;details&gt;
&lt;summary&gt;&lt;strong&gt;1. Halaman Publik (&lt;code&gt;/&lt;/code&gt;) vs Admin Tersembunyi (&lt;code&gt;/pages-admin&lt;/code&gt;)&lt;/strong&gt;&lt;/summary&gt;

- **Halaman Publik (`/`)**: Menampilkan daftar monitor, 60 batang histori *heartbeat*, ringkasan status (*Up / Down / Paused*), metrik 24 jam, grafik latensi *Chart.js*, dan log insiden tanpa tombol ubah/hapus/token.
- **Admin Console (`/pages-admin`)**: Dilengkapi tombol `+ New Monitor`, menu aksi cepat (`Test Ping Now`, `Pause/Resume`, `Edit`, `Delete`), modal pengaturan `Admin Token`, serta header `X-Robots-Tag: noindex, nofollow`.

&lt;/details&gt;

&lt;details&gt;
&lt;summary&gt;&lt;strong&gt;2. Konfigurasi Cepat di Bagian Atas &lt;code&gt;worker.js&lt;/code&gt;&lt;/strong&gt;&lt;/summary&gt;

Seluruh pengaturan inti diletakkan pada blok `WORKER_CONFIG` di baris teratas `worker.js` agar mudah disesuaikan:

```js
const WORKER_CONFIG = {
  D1_BINDING: 'DB',
  D1_DATABASE_NAME: 'uptime-db',
  D1_DATABASE_ID: 'ab94c80c-8be3-xxxxxxxx',
  CRON_SCHEDULE: '*/5 * * * *',
};
```

&lt;/details&gt;

&lt;details&gt;
&lt;summary&gt;&lt;strong&gt;3. Filtered Error Logs &amp; Auto-Schema D1&lt;/strong&gt;&lt;/summary&gt;

- **Error Filtering**: Timeout, DNS error, SSL error, maupun status HTTP 4xx/5xx disaring menjadi pesan ringkas yang aman (misalnya `Request Timeout`, `DNS Resolution Failed`, `Server Error (HTTP 502)`) tanpa membocorkan *stack trace* mentah.
- **Auto-Schema Initialization**: Jika tabel `monitors`, `heartbeats`, atau `incidents` belum dibuat di D1, Worker otomatis membuatnya saat request pertama masuk.

&lt;/details&gt;

&lt;details&gt;
&lt;summary&gt;&lt;strong&gt;4. Notifikasi Telegram Real-Time&lt;/strong&gt;&lt;/summary&gt;

Notifikasi hanya dikirim ke Telegram ketika terjadi perubahan status (`UP -> DOWN` atau `DOWN -> UP`) agar tidak memenuhi grup/chat saat layanan stabil.

&lt;/details&gt;

---

## Panduan Setup (Pilih Metode Deploy)

&lt;details open&gt;
&lt;summary&gt;&lt;strong&gt;Checklist Persiapan Awal (Wajib)&lt;/strong&gt;&lt;/summary&gt;

- [ ] Buat database D1 bernama `uptime-db` di **Cloudflare Dashboard -> Storage & Databases -> D1**.
- [ ] Pasang **D1 Binding** di **Worker -> Settings -> Bindings** dengan nama variabel `DB`.
- [ ] Tambahkan `ADMIN_SECRET` di **Worker -> Settings -> Variables and Secrets**.
- [ ] *(Opsional)* Tambahkan `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` untuk alert Telegram.
- [ ] Tambahkan **Cron Trigger** `*/5 * * * *` di **Worker -> Settings -> Trigger Events**.

&lt;/details&gt;

&lt;details&gt;
&lt;summary&gt;&lt;strong&gt;Metode A: Deploy via Cloudflare Dashboard (Quick Edit)&lt;/strong&gt;&lt;/summary&gt;

1. Buka [IzharDevelop/UptimeCf-Workers](https://github.com/IzharDevelop/UptimeCf-Workers) dan salin seluruh isi file `worker.js`.
2. Sesuaikan `WORKER_CONFIG` di bagian atas `worker.js` jika nama binding atau ID D1 Anda berbeda.
3. Buka **Cloudflare Dashboard -> Workers & Pages -> Edit code**, paste kode ke `worker.js`, lalu klik **Deploy**.
4. Buka `https://<worker-anda>.workers.dev/pages-admin`, klik **Admin Token** di pojok kiri bawah, masukkan `ADMIN_SECRET`, lalu tambahkan monitor pertama Anda.

&lt;/details&gt;

&lt;details&gt;
&lt;summary&gt;&lt;strong&gt;Metode B: Deploy via Wrangler CLI&lt;/strong&gt;&lt;/summary&gt;

```bash
git clone https://github.com/IzharDevelop/UptimeCf-Workers.git
cd UptimeCf-Workers

# 1. Inisialisasi tabel D1 (opsional karena sudah ada auto-schema)
npx wrangler d1 execute uptime-db --remote --file=./schema.sql

# 2. Set secret produksi
npx wrangler secret put ADMIN_SECRET
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID

# 3. Deploy Worker
npx wrangler deploy
```

&lt;/details&gt;

&lt;details&gt;
&lt;summary&gt;&lt;strong&gt;Metode C: One-Click Deploy sebagai Template Worker&lt;/strong&gt;&lt;/summary&gt;

Klik tombol di bawah ini untuk meng-clone repository `IzharDevelop/UptimeCf-Workers` langsung ke akun Cloudflare Anda:

[Deploy to Cloudflare Workers](https://www.google.com/search?q=https%3A%2F%2Fdeploy.workers.cloudflare.com%2F%3Furl%3Dhttps%3A%2F%2Fgithub.com%2FIzharDevelop%2FUptimeCf-Workers)

> [!IMPORTANT]
> Pastikan `wrangler.jsonc` / `wrangler.toml` pada repository tidak menyimpan `ADMIN_SECRET` secara *hardcoded* agar setiap pengguna baru diminta mengisinya saat proses deploy.

&lt;/details&gt;

---

## Referensi Endpoint API

| Method | Endpoint | Auth | Fungsi |
| :--- | :--- | :--- | :--- |
| `GET` | `/` | Publik | Halaman status uptime (*read-only*). |
| `GET` | `/pages-admin` | Publik UI / Bearer API | Panel manajemen monitor & token. |
| `GET` | `/api/dashboard` | Publik | Ringkasan status, daftar monitor, & 60 heartbeat terakhir. |
| `GET` | `/api/incidents` | Publik | 100 riwayat insiden terbaru lintas monitor. |
| `GET` | `/api/monitors/:id/details` | Publik | Detail monitor, latensi 24 jam, & log insiden. |
| `POST` | `/api/monitors` | `Bearer <ADMIN_SECRET>` | Tambah monitor baru & langsung ping awal. |
| `PATCH` | `/api/monitors/:id` | `Bearer <ADMIN_SECRET>` | Edit konfigurasi monitor. |
| `PATCH` | `/api/monitors/:id/toggle` | `Bearer <ADMIN_SECRET>` | Pause / Resume monitor. |
| `POST` | `/api/monitors/:id/ping` | `Bearer <ADMIN_SECRET>` | Jalankan pengecekan manual seketika. |
| `DELETE` | `/api/monitors/:id` | `Bearer <ADMIN_SECRET>` | Hapus monitor beserta seluruh riwayatnya. |

&lt;details&gt;
&lt;summary&gt;&lt;strong&gt;Contoh Payload Request &amp; Response API&lt;/strong&gt;&lt;/summary&gt;

**Tambah Monitor (`POST /api/monitors`):**

```json
{
  "name": "Production API",
  "url": "https://api.izhardev.my.id/health",
  "method": "GET",
  "expected_status": 200,
  "timeout_ms": 8000
}
```

**Response (`201 Created`):**

```json
{
  "monitor": {
    "id": 1,
    "name": "Production API",
    "url": "https://api.izhardev.my.id/health",
    "current_status": "UP",
    "last_latency_ms": 42
  }
}
```

&lt;/details&gt;

---

## Estimasi Kuota Cloudflare Free Tier

| Resource | Batas Gratis Harian | Estimasi Pemakaian (15 Monitor, Cron 5 Menit) | Status |
| :--- | :--- | :--- | :--- |
| **Workers Requests** | 100.000 req/hari | ~1.800 req/hari | Aman |
| **Subrequests / Run** | 50 subrequest | ~17 subrequest | Aman |
| **D1 Storage** | 5 GB | < 5 MB (retensi 7 hari) | Aman |
| **D1 Row Reads** | 5.000.000 reads/hari | ~50.000 reads/hari | Aman |
| **D1 Row Writes** | 100.000 writes/hari | ~4.500 writes/hari | Aman |

---

&lt;div align=&quot;center&quot;&gt;

## Developer

Dikembangkan oleh **izhardevelops**

[Website](https://www.google.com/search?q=https%3A%2F%2Fizhardev.my.id)
[Instagram](https://www.google.com/search?q=https%3A%2F%2Finstagram.com%2Fizhardev)
[](https://github.com/IzharDevelop/UptimeCf-Workers)

&lt;/div&gt;