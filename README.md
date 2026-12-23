# TikTok / M4A → MP3

Web untuk convert link TikTok atau file M4A ke MP3 (bisa banyak sekaligus), lalu download satu per satu atau sekaligus (ZIP).

## Cara kerja
- Browser tidak bisa mengambil video TikTok langsung (diblokir CORS), jadi konversi dilakukan di server.
- Server memakai **yt-dlp** (ambil audio) + **ffmpeg** (convert ke MP3).
- File MP3 disimpan sementara di server dan dihapus otomatis setelah 1 jam.

## Jalankan di lokal
Butuh Node.js 18+, `yt-dlp`, dan `ffmpeg` terpasang di komputer.

```bash
npm install
npm start
# buka http://localhost:3000
```

## Deploy di Dokploy
1. Push folder ini ke repo GitHub.
2. Di Dokploy: **Create Application** → sumber GitHub → Build Type: **Dockerfile**.
3. Port aplikasi: **3000**. Tambahkan domain di tab Domains.
4. Deploy.

## Pengaturan (environment variable, opsional)
| Variabel | Default | Fungsi |
|---|---|---|
| `PORT` | 3000 | Port server |
| `MAX_CONCURRENT` | 3 | Jumlah convert yang berjalan bersamaan di server |
| `FILE_TTL_MINUTES` | 60 | Berapa menit file MP3 disimpan sebelum dihapus |
| `JOB_TIMEOUT_SECONDS` | 180 | Batas waktu satu convert |

## Kalau mulai gagal semua
TikTok sering mengubah situsnya. Solusinya: **Redeploy** di Dokploy (image di-build ulang dan mengambil yt-dlp terbaru).

## API
- `POST /api/convert` body `{"url": "..."}` → `{id, filename, size}`
- `POST /api/convert-file` body = isi file M4A (maks. 100MB), header `X-Filename` = nama file (URL-encoded) → `{id, filename, size}`
- `GET /api/download/:id` → file MP3
- `GET /api/zip?ids=id1,id2` → ZIP berisi beberapa MP3
