const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const crypto = require('crypto');
const archiver = require('archiver');

const PORT = Number(process.env.PORT || 3000);
const TMP_DIR = process.env.TMP_DIR || path.join(os.tmpdir(), 'tiktok-mp3');
const FILE_TTL_MS = Number(process.env.FILE_TTL_MINUTES || 60) * 60 * 1000; // file dihapus setelah ini
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 3);              // jumlah convert paralel di server
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_SECONDS || 180) * 1000;
const YTDLP_BIN = process.env.YTDLP_BIN || 'yt-dlp';
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // sama dengan batas TikTok (100MB)
const LOG_TZ = process.env.LOG_TZ || 'Asia/Jakarta'; // container Docker default UTC, jadi zona waktu ditetapkan di sini

fs.mkdirSync(TMP_DIR, { recursive: true });

const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- helper ----------
// Log dengan hari + tanggal + jam, contoh: [Senin, 21 Desember 2026 pukul 14.05.03] DOWNLOAD ...
const logTime = new Intl.DateTimeFormat('id-ID', {
  timeZone: LOG_TZ, weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
function log(event, detail) {
  console.log(`[${logTime.format(new Date())}] ${event} ${detail}`);
}

const TIKTOK_HOST = /^(?:[a-z0-9-]+\.)*tiktok\.com$/i;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isTikTokUrl(value) {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && TIKTOK_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

function findMp3(id) {
  if (!ID_RE.test(id)) return null;
  const dir = path.join(TMP_DIR, id);
  if (!fs.existsSync(dir)) return null;
  const file = fs.readdirSync(dir).find((f) => f.toLowerCase().endsWith('.mp3'));
  return file ? { full: path.join(dir, file), name: file } : null;
}

// Antrian sederhana agar server tidak menjalankan terlalu banyak yt-dlp sekaligus
let running = 0;
const waiting = [];
function withLimit(task) {
  return new Promise((resolve, reject) => {
    const start = () => {
      running++;
      task().then(resolve, reject).finally(() => {
        running--;
        const next = waiting.shift();
        if (next) next();
      });
    };
    running < MAX_CONCURRENT ? start() : waiting.push(start);
  });
}

function runYtDlp(url, outDir) {
  return run('yt-dlp', YTDLP_BIN, [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--windows-filenames',
    '--max-filesize', '100M',
    '-x', '--audio-format', 'mp3', '--audio-quality', '0',
    '-o', path.join(outDir, '%(title,id).80B.%(ext)s'),
    url,
  ], friendlyError);
}

function runFfmpeg(input, output) {
  return run('ffmpeg', FFMPEG_BIN, [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    // file dari user tidak dipercaya: paksa format M4A/MP4 dan hanya boleh membaca file lokal
    '-protocol_whitelist', 'file', '-f', 'mov', '-i', input,
    '-map', '0:a:0', '-c:a', 'libmp3lame', '-q:a', '0',
    output,
  ], () => 'File rusak atau bukan M4A yang valid.');
}

function run(name, bin, args, toMessage) {
  return new Promise((resolve, reject) => {
    // spawn tanpa shell -> input user tidak bisa dipakai untuk command injection
    const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });

    const timer = setTimeout(() => proc.kill('SIGKILL'), JOB_TIMEOUT_MS);
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(err.code === 'ENOENT' ? `${name} tidak terpasang di server.` : err.message));
    });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal === 'SIGKILL') return reject(new Error('Proses terlalu lama (timeout).'));
      if (code !== 0) return reject(new Error(toMessage(stderr)));
      resolve();
    });
  });
}

// Nama file dari browser -> nama aman untuk disimpan (tanpa path, karakter terlarang, atau titik di depan)
function safeBaseName(header) {
  let name = '';
  try { name = decodeURIComponent(header || ''); } catch { /* pakai nama default */ }
  name = name.replace(/\.m4a$/i, '').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/^[.\s]+/, '');
  return [...name].slice(0, 60).join('').trim() || 'audio';
}

function friendlyError(stderr) {
  const s = stderr.toLowerCase();
  if (s.includes('ffmpeg') || s.includes('ffprobe')) return 'ffmpeg tidak terpasang di server.';
  if (s.includes('private')) return 'Video private / tidak bisa diakses.';
  if (s.includes('unsupported url')) return 'Link tidak didukung.';
  if (s.includes('max-filesize') || s.includes('larger than max')) return 'File terlalu besar (>100MB).';
  if (s.includes('404') || s.includes('not available') || s.includes('removed')) return 'Video tidak ditemukan / sudah dihapus.';
  if (s.includes('ip address is blocked') || s.includes('403')) return 'Diblokir TikTok (coba lagi nanti / update yt-dlp).';
  const last = stderr.trim().split('\n').filter(Boolean).pop() || 'Gagal convert.';
  return last.replace(/^ERROR:\s*/i, '').slice(0, 200);
}

// ---------- API ----------
// Convert satu link. Frontend memanggil ini per link (agar status tiap link terlihat).
app.post('/api/convert', async (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!isTikTokUrl(url)) {
    return res.status(400).json({ error: 'Bukan link TikTok yang valid.' });
  }
  const id = crypto.randomUUID();
  const outDir = path.join(TMP_DIR, id);
  fs.mkdirSync(outDir, { recursive: true });
  log('CONVERT MULAI', `id=${id} url=${url}`);

  try {
    await withLimit(() => runYtDlp(url, outDir));
    const mp3 = findMp3(id);
    if (!mp3) throw new Error('MP3 tidak ditemukan setelah convert.');
    const { size } = fs.statSync(mp3.full);
    log('CONVERT SELESAI', `id=${id} file="${mp3.name}" size=${size}`);
    res.json({ id, filename: mp3.name, size });
  } catch (err) {
    log('CONVERT GAGAL', `id=${id} url=${url} error="${err.message}"`);
    fs.rm(outDir, { recursive: true, force: true }, () => {});
    res.status(500).json({ error: err.message });
  }
});

// Convert satu file M4A. Isi file dikirim langsung sebagai body, namanya di header X-Filename.
app.post('/api/convert-file', async (req, res) => {
  const tooBig = () => Object.assign(new Error('File terlalu besar (>100MB).'), { status: 413 });
  const id = crypto.randomUUID();
  const outDir = path.join(TMP_DIR, id);
  const name = safeBaseName(req.get('X-Filename'));
  const input = path.join(outDir, 'input.m4a');
  log('CONVERT MULAI', `id=${id} upload="${name}.m4a"`);

  try {
    if (Number(req.get('Content-Length')) > MAX_UPLOAD_BYTES) throw tooBig();
    fs.mkdirSync(outDir, { recursive: true });
    let received = 0;
    const limit = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        received > MAX_UPLOAD_BYTES ? cb(tooBig()) : cb(null, chunk);
      },
    });
    await pipeline(req, limit, fs.createWriteStream(input));

    const output = path.join(outDir, `${name}.mp3`);
    await withLimit(() => runFfmpeg(input, output));
    fs.rmSync(input, { force: true });
    const { size } = fs.statSync(output);
    log('CONVERT SELESAI', `id=${id} file="${name}.mp3" size=${size}`);
    res.json({ id, filename: `${name}.mp3`, size });
  } catch (err) {
    log('CONVERT GAGAL', `id=${id} upload="${name}.m4a" error="${err.message}"`);
    fs.rm(outDir, { recursive: true, force: true }, () => {});
    if (!res.destroyed) res.status(err.status || 500).json({ error: err.message });
  }
});

// Download satu MP3
app.get('/api/download/:id', (req, res) => {
  const mp3 = findMp3(req.params.id);
  if (!mp3) {
    log('DOWNLOAD GAGAL', `id=${req.params.id} (file tidak ada / kedaluwarsa)`);
    return res.status(404).json({ error: 'File tidak ada / sudah kedaluwarsa.' });
  }
  log('DOWNLOAD MULAI', `id=${req.params.id} file="${mp3.name}"`);
  res.download(mp3.full, mp3.name, (err) => {
    if (err) log('DOWNLOAD GAGAL', `id=${req.params.id} file="${mp3.name}" error="${err.message}"`);
    else log('DOWNLOAD BERHASIL', `id=${req.params.id} file="${mp3.name}"`);
  });
});

// Download beberapa MP3 sekaligus dalam ZIP: /api/zip?ids=id1,id2,...
app.get('/api/zip', (req, res) => {
  const ids = String(req.query.ids || '').split(',').filter(Boolean).slice(0, 100);
  const files = ids.map(findMp3).filter(Boolean);
  if (!files.length) {
    log('DOWNLOAD ZIP GAGAL', `diminta=${ids.length} (tidak ada file)`);
    return res.status(404).json({ error: 'Tidak ada file untuk di-zip.' });
  }
  log('DOWNLOAD ZIP MULAI', `jumlah=${files.length}/${ids.length} file`);
  res.on('finish', () => log('DOWNLOAD ZIP BERHASIL', `jumlah=${files.length} file`));

  res.attachment('tiktok-mp3.zip');
  const zip = archiver('zip', { store: true }); // MP3 sudah terkompresi, jadi tidak dikompres lagi
  zip.on('error', (err) => {
    log('DOWNLOAD ZIP GAGAL', `error="${err.message}"`);
    res.destroy();
  });
  zip.pipe(res);

  const used = new Set();
  for (const f of files) {
    let name = f.name;
    for (let n = 2; used.has(name); n++) name = f.name.replace(/\.mp3$/i, ` (${n}).mp3`);
    used.add(name);
    zip.file(f.full, { name });
  }
  zip.finalize();
});

app.get('/healthz', (_req, res) => res.send('ok'));

// ---------- bersihkan file lama ----------
function cleanup() {
  const now = Date.now();
  for (const entry of fs.readdirSync(TMP_DIR)) {
    const p = path.join(TMP_DIR, entry);
    try {
      if (now - fs.statSync(p).mtimeMs > FILE_TTL_MS) fs.rmSync(p, { recursive: true, force: true });
    } catch { /* abaikan */ }
  }
}
setInterval(cleanup, 10 * 60 * 1000).unref();
cleanup();

app.listen(PORT, () => console.log(`TikTok → MP3 jalan di http://localhost:${PORT}`));
