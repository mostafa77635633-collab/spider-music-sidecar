'use strict';
/*
 * Music sidecar for @Spider1rbot.
 *
 * The Cloudflare Worker stays the bot: it keeps the webhook, the Gemini
 * replies, the games and the KV memory. It forwards the "يوت" command here.
 * This service downloads the track and sends it as an audio file with the
 * SAME bot token. It never calls getUpdates, so the two never fight over
 * updates.
 *
 * Zero npm dependencies: Node 22 stdlib + the yt-dlp binary + ffmpeg.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const APP = process.env.APP_DIR || __dirname;
const PORT = parseInt(process.env.PORT || '8080', 10);
const TOKEN = (process.env.BOT_TOKEN || '').trim();
const SECRET = (process.env.SIDECAR_SECRET || '').trim();
const ADMIN_ID = (process.env.ADMIN_ID || '').trim();
const MAX_CONCURRENT = parseInt(process.env.MAX_CONCURRENT || '1', 10);
const MAX_QUEUE = parseInt(process.env.MAX_QUEUE || '5', 10);
const MAX_FILE_MB = parseFloat(process.env.MAX_FILE_MB || '49');
const MAX_TRACK_SECONDS = parseInt(process.env.MAX_TRACK_SECONDS || '1800', 10);
const YTDLP = process.env.YTDLP_BIN || 'yt-dlp';
const YT_FIX = path.join(APP, 'yt_fix');
const POT_BIN = path.join(YT_FIX, 'bgutil-pot');
const QJS = path.join(YT_FIX, 'qjs');
const PLUGIN_DIR = path.join(YT_FIX, 'plugin');
const WARP_DIR = path.join(YT_FIX, 'warp');
const POT_PORT = parseInt(process.env.POT_PORT || '4416', 10);
const WARP_PORT = parseInt(process.env.WARP_PORT || '40000', 10);
const WARP_PROXY = 'socks5://127.0.0.1:' + WARP_PORT;
const COOKIES = (process.env.YTDLP_COOKIES || '').trim();
const TMP = process.env.TMP_DIR || '/tmp/music';
const TG = 'https://api.telegram.org/bot' + TOKEN;

const startedAt = Date.now();
const seen = new Map();          // update_id -> ts (dedupe)
const queue = [];
let running = 0;
let helpers = { pot: false, warp: false };
let ytVersion = '?';

// ---------------------------------------------------------------- utilities
function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function sh(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, env: { ...process.env, ...(opts.env || {}) } });
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, opts.timeout || 120000);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e) }); });
  });
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ----------------------------------------------------------------- telegram
async function tg(method, payload) {
  const res = await fetch(TG + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error('telegram ' + method + ': ' + (data.description || res.status));
  return data.result;
}

async function tgSendAudio(chatId, filePath, meta) {
  const buf = await fs.promises.readFile(filePath);
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('audio', new Blob([buf], { type: 'audio/mpeg' }), meta.filename);
  if (meta.title) form.append('title', meta.title.slice(0, 64));
  if (meta.performer) form.append('performer', meta.performer.slice(0, 64));
  if (meta.duration) form.append('duration', String(Math.round(meta.duration)));
  if (meta.thumb) form.append('thumbnail', new Blob([meta.thumb], { type: 'image/jpeg' }), 'cover.jpg');
  if (meta.caption) form.append('caption', meta.caption.slice(0, 1024));
  const res = await fetch(TG + '/sendAudio', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(180000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error('sendAudio: ' + (data.description || res.status));
  return data.result;
}

async function editSafe(chatId, messageId, text) {
  if (!messageId) return;
  try {
    await tg('editMessageText', { chat_id: chatId, message_id: messageId, text });
  } catch (e) { /* message gone or unchanged: not worth failing over */ }
}

// ------------------------------------------------------------------ helpers
function portOpen(port) {
  return new Promise((resolve) => {
    const net = require('net');
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.setTimeout(1500, () => { s.destroy(); resolve(false); });
  });
}

async function potAlive() {
  try {
    const r = await fetch('http://127.0.0.1:' + POT_PORT + '/ping', { signal: AbortSignal.timeout(3000) });
    return r.status === 200;
  } catch (_) { return false; }
}

async function startPot() {
  if (!fs.existsSync(POT_BIN)) { log('no bgutil-pot binary at', POT_BIN); return; }
  if (await potAlive()) return;
  const out = fs.openSync('/tmp/pot.log', 'a');
  const child = spawn(POT_BIN, ['server', '--host', '127.0.0.1', '--port', String(POT_PORT)],
    { stdio: ['ignore', out, out], detached: false });
  child.on('exit', (code) => log('bgutil-pot exited', code));
  log('bgutil-pot started, pid', child.pid);
}

async function startWarp(fresh = false) {
  const wgcf = path.join(WARP_DIR, 'wgcf');
  const wireproxy = path.join(WARP_DIR, 'wireproxy');
  const conf = path.join(WARP_DIR, 'wireproxy.conf');
  const profile = path.join(WARP_DIR, 'wgcf-profile.conf');
  const account = path.join(WARP_DIR, 'wgcf-account.toml');
  if (!fs.existsSync(wireproxy) || !fs.existsSync(wgcf)) { log('no wireproxy/wgcf in', WARP_DIR); return; }
  if (fresh) {
    for (const f of [conf, profile, account]) { try { fs.rmSync(f, { force: true }); } catch (_) {} }
    try { fs.rmSync('/tmp/wireproxy.log', { force: true }); } catch (_) {}
  }
  if (!fs.existsSync(profile)) {
    log('registering a free WARP account');
    await sh(wgcf, ['register', '--accept-tos'], { cwd: WARP_DIR, timeout: 120000 });
    await sh(wgcf, ['generate'], { cwd: WARP_DIR, timeout: 60000 });
  }
  if (!fs.existsSync(profile)) { log('WARP registration failed'); return; }
  if (!fs.existsSync(conf)) {
    const body = fs.readFileSync(profile, 'utf8').trim();
    fs.writeFileSync(conf, body + '\n\n[Socks5]\nBindAddress = 127.0.0.1:' + WARP_PORT + '\n');
  }
  if (await portOpen(WARP_PORT)) return;
  const out = fs.openSync('/tmp/wireproxy.log', 'a');
  const child = spawn(wireproxy, ['-c', conf], { cwd: WARP_DIR, stdio: ['ignore', out, out] });
  child.on('exit', (code) => log('wireproxy exited', code));
  log('wireproxy started, pid', child.pid);
  // the port opens before the tunnel is usable
  for (let i = 0; i < 20; i++) {
    if (await portOpen(WARP_PORT)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  await new Promise((r) => setTimeout(r, 4000));
}

// Some WARP exits are blocked by YouTube. Re-registering gets a different
// tunnel, so a failed download rotates once before giving up.
let rotating = null;
async function rotateWarp() {
  if (rotating) return rotating;
  rotating = (async () => {
    log('rotating the WARP account');
    const pids = await sh('pkill', ['-f', 'wireproxy -c'], { timeout: 10000 });
    log('stopped wireproxy:', pids.code === 0 ? 'yes' : 'no');
    await new Promise((r) => setTimeout(r, 1500));
    await startWarp(true);
    helpers.warp = await portOpen(WARP_PORT);
    log('rotation done, warp=' + helpers.warp);
  })();
  try { await rotating; } finally { rotating = null; }
}

async function helpersUp() {
  helpers.pot = await potAlive();
  helpers.warp = await portOpen(WARP_PORT);
  return helpers.pot && helpers.warp;
}

// ------------------------------------------------------------------- yt-dlp
function ytdlpArgs(extra = [], withRoute = true) {
  const args = ['--no-playlist', '--no-warnings', '--socket-timeout', '20', '--retries', '2'];
  if (fs.existsSync(QJS)) args.push('--js-runtimes', 'quickjs:' + QJS);
  if (fs.existsSync(path.join(PLUGIN_DIR, 'yt_dlp_plugins'))) args.push('--plugin-dirs', PLUGIN_DIR);
  if (COOKIES && fs.existsSync(COOKIES)) args.push('--cookies', COOKIES);
  if (withRoute) {
    args.push('--extractor-args', 'youtubepot-bgutilhttp:base_url=http://127.0.0.1:' + POT_PORT);
    if (helpers.warp) args.push('--proxy', WARP_PROXY);
  }
  return args.concat(extra);
}

function parseRows(out) {
  return String(out || '').split('\n').map((l) => l.split('\t'))
    .filter((c) => c.length >= 3 && /^[A-Za-z0-9_-]{6,}$/.test(c[0]));
}

async function search(query) {
  // Search extracts metadata for every hit, so it hits the same YouTube bot
  // check as the download: it has to go through the same route.
  const extra = ['--print', '%(id)s\t%(title)s\t%(duration)s\t%(uploader)s', 'ytsearch5:' + query];
  let rows = [];
  if (helpers.warp) {
    const r1 = await sh(YTDLP, ytdlpArgs(extra, true), { timeout: 150000 });
    rows = parseRows(r1.out);
  }
  if (!rows.length) {
    const r2 = await sh(YTDLP, ytdlpArgs(extra, false), { timeout: 90000 });
    rows = parseRows(r2.out);
  }
  for (const [id, title, duration, uploader] of rows) {
    const dur = parseInt(duration, 10);
    if (Number.isFinite(dur) && dur > 0 && dur <= MAX_TRACK_SECONDS) {
      return { id, title: title || query, duration: dur, uploader: uploader || '' };
    }
  }
  return null;
}

async function download(track, dir) {
  const out = path.join(dir, '%(id)s.%(ext)s');
  const base = ytdlpArgs(['-f', 'bestaudio/best', '-x', '--audio-format', 'mp3',
    '--audio-quality', '5', '--embed-metadata', '-o', out,
    'https://www.youtube.com/watch?v=' + track.id]);
  let r = await sh(YTDLP, base, { timeout: 240000 });
  if (r.code !== 0 && helpers.warp) {
    log('download failed on the WARP route, retrying direct');
    const direct = base.filter((a, i, arr) => !(a === '--proxy' || arr[i - 1] === '--proxy'));
    r = await sh(YTDLP, direct, { timeout: 240000 });
  }
  if (r.code !== 0 && /not a bot|Sign in to confirm/i.test(r.err || '')) {
    log('YouTube bot check on this route, rotating WARP and retrying once');
    await rotateWarp();
    r = await sh(YTDLP, base, { timeout: 240000 });
  }
  if (r.code !== 0) throw new Error((r.err || '').trim().split('\n').slice(-2).join(' ') || 'yt-dlp failed');
  const file = path.join(dir, track.id + '.mp3');
  if (!fs.existsSync(file)) throw new Error('no mp3 produced');
  return file;
}

async function thumbnail(track) {
  try {
    const r = await fetch('https://i.ytimg.com/vi/' + track.id + '/mqdefault.jpg',
      { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length > 0 && buf.length < 200000 ? buf : null;
  } catch (_) { return null; }
}

function splitTitle(title) {
  const m = /^(.{2,60}?)\s+[-–—]\s+(.+)$/.exec(title);
  if (m) return { performer: m[1].trim(), title: m[2].trim() };
  return { performer: '', title: title.trim() };
}

// --------------------------------------------------------------------- jobs
async function runJob(job) {
  const dir = path.join(TMP, 'job-' + job.id);
  fs.mkdirSync(dir, { recursive: true });
  let statusId = null;
  try {
    const msg = await tg('sendMessage', {
      chat_id: job.chat_id,
      text: '🔎 بدور على: ' + job.query,
      reply_to_message_id: job.message_id || undefined,
      allow_sending_without_reply: true,
    }).catch(() => null);
    statusId = msg && msg.message_id;

    const track = await search(job.query);
    if (!track) {
      await editSafe(job.chat_id, statusId, '🚫 ملقيتش الأغنية دي. جرب تكتب اسمها بشكل تاني.');
      return;
    }
    await editSafe(job.chat_id, statusId, '⏳ بحمّل: ' + track.title);

    const file = await download(track, dir);
    const sizeMb = fs.statSync(file).size / (1024 * 1024);
    if (sizeMb > MAX_FILE_MB) {
      await editSafe(job.chat_id, statusId, '⚠️ الأغنية حجمها ' + sizeMb.toFixed(1) + ' ميجا، أكبر من حد تليجرام.');
      return;
    }

    log('job', job.id, 'downloaded', sizeMb.toFixed(2) + 'MB ->', track.title);
    const parts = splitTitle(track.title);
    const thumb = await thumbnail(track);
    await tgSendAudio(job.chat_id, file, {
      filename: track.id + '.mp3',
      title: parts.title,
      performer: parts.performer || track.uploader,
      duration: track.duration,
      thumb,
      caption: '🎵 ' + track.title + '\n⏱️ ' + Math.floor(track.duration / 60) + ':' +
        String(track.duration % 60).padStart(2, '0') + (job.user_name ? '\n👤 ' + job.user_name : ''),
    });
    if (statusId) await tg('deleteMessage', { chat_id: job.chat_id, message_id: statusId }).catch(() => {});
    log('job', job.id, 'done:', track.title);
  } catch (e) {
    log('job', job.id, 'failed:', e.message);
    await editSafe(job.chat_id, statusId,
      '🚫 التحميل فشل. جرب تاني بعد شوية.\n' + String(e.message).slice(0, 200));
    if (ADMIN_ID) {
      tg('sendMessage', { chat_id: ADMIN_ID, text: '⚠️ فشل تحميل: ' + job.query + '\n' + String(e.message).slice(0, 300) })
        .catch(() => {});
    }
  } finally {
    fs.rm(dir, { recursive: true, force: true }, () => {});
  }
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    running++;
    runJob(job).finally(() => { running--; pump(); });
  }
}

function enqueue(job) {
  if (queue.length >= MAX_QUEUE) return false;
  queue.push(job);
  pump();
  return true;
}

// ------------------------------------------------------------------- server
function json(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
    helpers.pot = await potAlive();
    helpers.warp = await portOpen(WARP_PORT);
    return json(res, 200, {
      ok: true,
      service: 'spider-music-sidecar',
      ytdlp: ytVersion,
      pot: helpers.pot,
      warp: helpers.warp,
      cookies: Boolean(COOKIES),
      jobs: running,
      queued: queue.length,
      uptime_s: Math.floor((Date.now() - startedAt) / 1000),
    });
  }

  if (req.method === 'POST' && url.pathname === '/warm') {
    if (!safeEqual(req.headers['x-sidecar-secret'], SECRET)) return json(res, 401, { ok: false });
    const up = await helpersUp();
    return json(res, up ? 200 : 503, { ok: up, pot: helpers.pot, warp: helpers.warp });
  }

  if (req.method !== 'POST' || url.pathname !== '/music') {
    return json(res, 404, { ok: false, error: 'not found' });
  }

  if (!safeEqual(req.headers['x-sidecar-secret'], SECRET)) {
    return json(res, 401, { ok: false, error: 'bad secret' });
  }

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    return json(res, 400, { ok: false, error: 'bad json' });
  }

  const chatId = body.chat_id;
  const query = String(body.query || '').trim();
  if (!chatId || !query) return json(res, 400, { ok: false, error: 'chat_id and query are required' });

  const key = String(body.update_id || '');
  if (key) {
    const now = Date.now();
    for (const [k, ts] of seen) if (now - ts > 600000) seen.delete(k);
    if (seen.has(key)) return json(res, 200, { ok: true, duplicate: true });
    seen.set(key, now);
  }

  if (!helpers.pot || !helpers.warp) helpersUp().catch(() => {});

  const job = {
    id: crypto.randomBytes(6).toString('hex'),
    chat_id: chatId,
    message_id: body.message_id,
    user_id: body.user_id,
    user_name: body.user_name || '',
    query,
  };
  if (!enqueue(job)) return json(res, 503, { ok: false, error: 'busy, try again in a moment' });
  log('job', job.id, 'accepted:', query);
  return json(res, 202, { ok: true, job: job.id });
});

async function boot() {
  if (!TOKEN) { console.error('BOT_TOKEN is required'); process.exit(2); }
  if (!SECRET) { console.error('SIDECAR_SECRET is required'); process.exit(2); }
  fs.mkdirSync(TMP, { recursive: true });
  const v = await sh(YTDLP, ['--version'], { timeout: 60000 });
  ytVersion = (v.out || v.err || '?').trim().split('\n')[0];
  log('yt-dlp', ytVersion, '| node', process.version);
  server.listen(PORT, '0.0.0.0', () => log('sidecar listening on', PORT));
  await startPot();
  await startWarp();
  setTimeout(async () => {
    const up = await helpersUp();
    log('helpers: pot=' + up.pot + ' warp=' + up.warp);
  }, 8000);
}

boot();
