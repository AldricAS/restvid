// npm i express multer cors firebase-admin   (ffmpeg + ffprobe harus terpasang)
const express = require('express'), multer = require('multer'), cors = require('cors');
const admin = require('firebase-admin'), { execFile } = require('child_process');
const fs = require('fs'), crypto = require('crypto');

// Jangan sampai server mati karena satu error: catat di log, lanjut jalan
process.on('unhandledRejection', e => console.error('unhandledRejection:', e));
process.on('uncaughtException', e => console.error('uncaughtException:', e));

admin.initializeApp({ credential: admin.credential.cert(require('./serviceAccount.json')) });
const db = admin.firestore();
const ADM = ['adelardsaputraaldric@gmail.com', 'pelangganmyrepublicair@gmail.com']; // admin (email Google terverifikasi)

const DIR = '/var/www/videos', BASE = 'https://video.aldx.my.id/v/', TMP = '/tmp/up';
const MAX_SHORT = 60, MAX_LONG = 900, PER_HOUR = 10, MIN_FREE = 1e9; // detik, detik, upload/jam, byte
fs.mkdirSync(TMP, { recursive: true });

const up = multer({ dest: TMP, limits: { fileSize: 300 * 1024 * 1024 } })
  .fields([{ name: 'video', maxCount: 1 }, { name: 'thumb', maxCount: 1 }]);
const run = (c, a) => new Promise((ok, no) => execFile(c, a, (e, o) => e ? no(e) : ok(o)));
const ff = a => run('ffmpeg', ['-y', '-loglevel', 'error', '-threads', '1', ...a]);
const rm = f => fs.unlink(f, () => {});

// antrean: hanya satu video diproses pada satu waktu (hemat RAM)
let q = Promise.resolve();
const enqueue = f => { const r = q.then(f, f); q = r.catch(() => {}); return r; };

// bungkus handler async supaya error tidak menjatuhkan proses
const safe = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
  console.error(e);
  if (!res.headersSent) res.status(500).send('Error server');
});

const hits = {};
const app = express();
app.use(cors());
app.use(express.json());

async function who(req, res) {
  try { return await admin.auth().verifyIdToken((req.headers.authorization || '').replace('Bearer ', '')); }
  catch { res.status(401).send('Belum login'); }
}

app.post('/api/upload', safe(async (req, res) => {
  const u = await who(req, res); if (!u) return;
  const now = Date.now(), h = (hits[u.uid] = (hits[u.uid] || []).filter(t => now - t < 36e5));
  if (h.length >= PER_HOUR) return res.status(429).send('Batas ' + PER_HOUR + ' upload per jam');

  // cek ban: kalau Firestore error, upload tetap jalan (errornya dicatat di log)
  try {
    const ud = await db.collection('users').doc(u.uid).get();
    if (ud.exists && ud.data().ban) return res.status(403).send('Akun dibanned');
  } catch (e) { console.error('cek ban gagal:', e.code, e.message); }

  try {
    const st = fs.statfsSync('/');
    if (st.bavail * st.bsize < MIN_FREE) return res.status(507).send('Penyimpanan server hampir penuh');
  } catch (e) { console.error('statfs:', e.message); }

  up(req, res, err => {
    const f = req.files && req.files.video && req.files.video[0];
    const clean = () => Object.values(req.files || {}).flat().forEach(x => rm(x.path));
    if (err || !f || !(f.mimetype || '').startsWith('video/')) { clean(); return res.status(400).send('Video tidak valid'); }
    h.push(now);
    enqueue(async () => {
      const id = crypto.randomUUID(), urls = {}, t = req.files.thumb && req.files.thumb[0];
      try {
        const info = (await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
          'stream=height:format=duration', '-of', 'csv=p=0', f.path])).trim().split(/\s+/);
        const [hgt, dur] = [parseInt(info[0]), parseFloat(info[1])];
        const max = req.body.type === 'short' ? MAX_SHORT : MAX_LONG;
        if (!(dur > 0) || dur > max) return res.status(400).send('Durasi maksimal ' + max + ' detik');
        const sizes = [360, 720]; if (hgt >= 1080) sizes.push(1080);
        for (const x of sizes) {
          await ff(['-i', f.path, '-vf', `scale=-2:'min(${x},ih)'`, '-c:v', 'libx264', '-preset', 'veryfast',
            '-crf', '26', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', `${DIR}/${id}_${x}.mp4`]);
          urls[x] = `${BASE}${id}_${x}.mp4`;
        }
        if (t) await ff(['-i', t.path, '-vf', 'scale=640:-2', `${DIR}/${id}.jpg`]);
        else await ff(['-ss', '0.5', '-i', f.path, '-frames:v', '1', '-vf', 'scale=640:-2', `${DIR}/${id}.jpg`]);
        res.json({ urls, thumb: `${BASE}${id}.jpg` });
      } catch (e) {
        console.error('proses video gagal:', e.message);
        if (!res.headersSent) res.status(500).send('Gagal memproses video');
      } finally { clean(); }
    });
  });
}));

// Hapus video: file di disk ikut dihapus (hanya pemilik video atau admin)
app.post('/api/delete', safe(async (req, res) => {
  const u = await who(req, res); if (!u) return;
  const id = String((req.body || {}).id || '');
  if (!id) return res.status(400).send('ID kosong');
  const ref = db.collection('videos').doc(id), d = await ref.get();
  if (!d.exists) return res.send('ok');
  let adm = !!u.email_verified && ADM.includes(u.email);
  if (!adm) { try { adm = ((await db.doc('config/roles').get()).data().admins || []).includes(u.uid); } catch {} }
  if (d.data().uid !== u.uid && !adm) return res.status(403).send('Bukan videomu');
  for (const x of [...Object.values(d.data().urls || {}), d.data().thumb]) {
    const n = String(x || '').split('/v/')[1];
    if (/^[\w-]+\.(mp4|jpg)$/.test(n || '')) rm(`${DIR}/${n}`);
  }
  await ref.delete();
  res.send('ok');
}));

const server = app.listen(3000, '127.0.0.1');
// upload besar lewat 4G bisa lebih dari 5 menit; matikan batas waktu bawaan Node
server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
