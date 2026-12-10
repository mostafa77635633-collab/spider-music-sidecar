'use strict';
/*
 * Supervisor for the music sidecar.
 *
 *  - runs server.js and restarts it if it dies
 *  - once a day installs the newest yt-dlp, proves it can still fetch a track,
 *    and rolls back to the previous binary if it cannot
 *  - tells the owner in Telegram what happened
 *
 * The yt-dlp binary it manages lives in DATA_DIR so a restart or an update can
 * be rolled back with a file copy. The image ships a seed copy in /opt/yt-dlp.
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const APP = process.env.APP_DIR || __dirname;
const DATA = process.env.DATA_DIR || '/data';
const PORT = parseInt(process.env.PORT || '8080', 10);
const TOKEN = (process.env.BOT_TOKEN || '').trim();
const ADMIN_ID = (process.env.ADMIN_ID || '').trim();
const UPDATE_HOUR = parseInt(process.env.YTDLP_UPDATE_HOUR_UTC || '4', 10);
const UPDATE_ENABLED = process.env.YTDLP_UPDATE_ENABLED !== '0';
const SEED = process.env.YTDLP_SEED || '/opt/yt-dlp/yt-dlp';
const BIN = path.join(DATA, 'yt-dlp');
const PREV = path.join(DATA, 'yt-dlp.prev');
const POT_PORT = parseInt(process.env.POT_PORT || '4416', 10);
const WARP_PORT = parseInt(process.env.WARP_PORT || '40000', 10);
const QJS = path.join(APP, 'yt_fix', 'qjs');
const PLUGIN = path.join(APP, 'yt_fix', 'plugin');
const RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';
const TEST_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';

function log(...a) { console.log(new Date().toISOString(), '[supervisor]', ...a); }

function sh(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { ...opts });
    let out = '', err = '';
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (_) {} }, opts.timeout || 120000);
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
    c.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e) }); });
  });
}

async function notify(text) {
  if (!TOKEN || !ADMIN_ID) { log('no token/admin - alert not sent:', text.replace(/\n/g, ' | ')); return; }
  try {
    await fetch('https://api.telegram.org/bot' + TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: ADMIN_ID, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(20000),
    });
    log('owner notified');
  } catch (e) { log('notify failed:', e.message); }
}

function portOpen(port) {
  return new Promise((resolve) => {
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

async function health() {
  try {
    const r = await fetch('http://127.0.0.1:' + PORT + '/health', { signal: AbortSignal.timeout(10000) });
    return await r.json();
  } catch (_) { return null; }
}

async function waitReady(seconds = 180) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const pot = await potAlive();
    const warp = await portOpen(WARP_PORT);
    const h = await health();
    if (h && pot && warp) return true;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return false;
}

function version(bin = BIN) {
  const r = require('child_process').spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 60000 });
  return (r.stdout || r.stderr || '').trim().split('\n')[0] || null;
}

async function selftest() {
  const args = ['--proxy', 'socks5://127.0.0.1:' + WARP_PORT,
    '--extractor-args', 'youtubepot-bgutilhttp:base_url=http://127.0.0.1:' + POT_PORT,
    '-f', 'bestaudio/best', '--simulate', '--no-playlist', '--print', '%(title)s', TEST_URL];
  if (fs.existsSync(QJS)) args.unshift('--js-runtimes', 'quickjs:' + QJS);
  if (fs.existsSync(path.join(PLUGIN, 'yt_dlp_plugins'))) args.unshift('--plugin-dirs', PLUGIN);
  const r = await sh(BIN, args, { timeout: 180000 });
  const title = (r.out || '').trim();
  if (r.code === 0 && title) { log('selftest ok:', title.slice(0, 60)); return true; }
  log('selftest failed:', ((r.err || '').trim().split('\n').slice(-2).join(' ') || 'no output'));
  return false;
}

let child = null;
let childStartedAt = 0;

function startChild() {
  log('starting server.js with', BIN);
  childStartedAt = Date.now();
  child = spawn(process.execPath, [path.join(APP, 'server.js')], {
    cwd: APP,
    stdio: 'inherit',
    env: { ...process.env, YTDLP_BIN: BIN, APP_DIR: APP, DATA_DIR: DATA },
  });
  child.on('exit', (code, sig) => log('server.js exited', code, sig));
}

async function stopChild() {
  if (!child || child.exitCode !== null) return;
  log('stopping server.js');
  child.kill('SIGTERM');
  await new Promise((r) => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} r(); }, 15000);
    child.on('exit', () => { clearTimeout(t); r(); });
  });
}

async function fetchLatestBinary() {
  const res = await fetch(RELEASE, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error('download ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10 * 1024 * 1024) throw new Error('downloaded file looks too small');
  const tmp = BIN + '.new';
  fs.writeFileSync(tmp, buf);
  fs.chmodSync(tmp, 0o755);
  return tmp;
}

async function dailyUpdate() {
  const before = version();
  log('daily yt-dlp check, installed:', before);
  let tmp;
  try {
    tmp = await fetchLatestBinary();
  } catch (e) {
    await notify('⚠️ تحديث yt-dlp فشل (تنزيل). البوت شغال على ' + before + '.');
    return;
  }
  const after = version(tmp);
  if (!after) {
    fs.rmSync(tmp, { force: true });
    await notify('⚠️ النسخة الجديدة من yt-dlp مش بتشتغل أصلًا، مسحت التحديث. البوت على ' + before + '.');
    return;
  }
  if (after === before) {
    fs.rmSync(tmp, { force: true });
    log('already newest:', after);
    return;
  }

  log('installing', after, '(was', before + ')');
  try { fs.copyFileSync(BIN, PREV); } catch (_) {}
  fs.renameSync(tmp, BIN);
  await stopChild();
  startChild();
  const ready = await waitReady(180);
  if (ready && await selftest()) {
    await notify('✅ اتحدّث yt-dlp لوحده: ' + after + ' (كان ' + before + ') واتجرب على أغنية واشتغل.');
    return;
  }
  log('new version failed, rolling back to', before);
  try { fs.copyFileSync(PREV, BIN); } catch (e) { log('rollback copy failed:', e.message); }
  await stopChild();
  startChild();
  const back = await waitReady(180);
  if (back && await selftest()) {
    await notify('⚠️ نسخة yt-dlp الجديدة (' + after + ') مش شغالة، رجّعت ' + before + ' والبوت شغال.');
  } else {
    await notify('⚠️ النسختين فشلوا في الاختبار. البوت على ' + before + ' — غالبًا يوتيوب بيحجب السيرفر دلوقتي.');
  }
}

function secondsUntilRun() {
  const now = Date.now();
  const d = new Date();
  const target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), UPDATE_HOUR, 0, 0);
  const next = target > now ? target : target + 86400000;
  return Math.max(60, Math.floor((next - now) / 1000));
}

async function main() {
  if (!TOKEN) { console.error('BOT_TOKEN is required'); process.exit(2); }
  fs.mkdirSync(DATA, { recursive: true });

  if (!fs.existsSync(BIN)) {
    if (fs.existsSync(SEED)) {
      fs.copyFileSync(SEED, BIN);
      fs.chmodSync(BIN, 0o755);
      log('seeded yt-dlp into', BIN);
    } else {
      log('no seed binary and none in data dir');
    }
  }
  log('managed yt-dlp:', version());

  startChild();

  let next = UPDATE_ENABLED ? Date.now() + secondsUntilRun() * 1000 : null;
  if (next) log('next update in', Math.round((next - Date.now()) / 60000), 'min');

  setInterval(async () => {
    if (next && Date.now() >= next) {
      next = Date.now() + secondsUntilRun() * 1000;
      try { await dailyUpdate(); } catch (e) { log('update crashed:', e.message); await notify('⚠️ حلقة تحديث yt-dlp وقعت: ' + e.message); }
    }
    if (child && child.exitCode !== null) {
      const lived = Date.now() - childStartedAt;
      log('server.js is down (lived', Math.round(lived / 1000), 's), restarting');
      if (lived < 20000) await notify('⚠️ السيرفر بيفصل بسرعة. هفضل أحاول، راجع اللوج.');
      startChild();
    }
  }, 10000);

  // first-boot report so the owner knows the sidecar is alive and whether the
  // download path actually works on this host
  setTimeout(async () => {
    const ready = await waitReady(240);
    const h = await health();
    if (ready) {
      const ok = await selftest();
      log('boot check: ready=' + ready + ' selftest=' + ok);
      if (!ok) await notify('⚠️ السيرفر شغال بس اختبار التحميل فشل. ممكن يوتيوب بيحجب IP السيرفر — التحميل محتاج كوكيز أو بروكسي.');
    } else {
      await notify('⚠️ السيرفر شغال بس WARP أو مولّد التوكن مش اشتغل. التحميل غالبًا هيفشل — راجع اللوج.');
    }
    log('health:', JSON.stringify(h));
  }, 15000);
}

process.on('SIGTERM', async () => { await stopChild(); process.exit(0); });
process.on('SIGINT', async () => { await stopChild(); process.exit(0); });

main();
