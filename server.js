#!/usr/bin/env node
'use strict';

// hoerbuch-debrid - Debrid-Downloader für Hörbücher auf dem Homedroid.
// Sendet Magnet-Links an den Debrid-Anbieter, lädt die fertigen Audiodateien
// in die Audiobookshelf-Bibliothek und stößt dort einen Scan an.
// Node >= 18, keine externen Abhängigkeiten.
// Nur für Inhalte verwenden, zu deren Bezug du berechtigt bist.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

// Konfiguration liegt im persistenten Shared-Storage (ueberlebt Redeploys),
// Rueckfall ist das Deployment-Verzeichnis.
const PERSIST_CONFIG_DIR = '/storage/emulated/0/hoerbuch-debrid';
let CONFIG_PATH = process.env.HD_CONFIG || '';
if (!CONFIG_PATH) {
  try {
    fs.mkdirSync(PERSIST_CONFIG_DIR, { recursive: true });
    fs.accessSync(PERSIST_CONFIG_DIR, fs.constants.W_OK);
    CONFIG_PATH = path.join(PERSIST_CONFIG_DIR, 'config.json');
  } catch (err) {
    CONFIG_PATH = path.join(__dirname, 'config.json');
  }
}
let config = {};
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (err) {
  if (process.env.HD_STRICT === '1') throw err;
}

const PROVIDER = String(process.env.HD_PROVIDER || config.provider || 'realdebrid').toLowerCase();
const API_KEY = process.env.HD_API_KEY || config.apiKey || '';
const DEFAULT_OUTPUT_DIRS = ['/storage/emulated/0/Audiobooks'];
const OUTPUT_DIR = process.env.HD_OUTPUT_DIR || config.outputDir ||
  DEFAULT_OUTPUT_DIRS.find(function (p) { return fs.existsSync(p); }) || path.join(__dirname, 'downloads');
const ABS_URL = String(process.env.HD_ABS_URL || config.absUrl || 'http://127.0.0.1:13378').replace(/\/+$/, '');
const ABS_TOKEN = process.env.HD_ABS_TOKEN || config.absToken || '';
const PORT = Number(process.env.HD_PORT || config.port || 8190);
const POLL_MS = Number(process.env.HD_POLL_MS || config.pollMs || 10000);

const BOT_CFG = {
  token: String(process.env.TG_TOKEN || config.tgToken || '').trim(),
  chatId: String(process.env.TG_CHAT_ID || config.tgChatId || '').trim(),
  xboxMac: String(process.env.XBOX_MAC || config.xboxMac || '').trim(),
  xboxBroadcast: String(process.env.XBOX_BROADCAST || config.xboxBroadcast || '192.168.1.255').trim() || '192.168.1.255'
};

const XBOX_CFG = {
  host: String(process.env.XBOX_HOST || config.xboxHost || '').trim(),
  user: String(process.env.XBOX_USER || config.xboxUser || '').trim(),
  pass: String(process.env.XBOX_PASS || config.xboxPass || ''),
  romDir: String(process.env.XBOX_ROM_DIR || config.romDir || '/storage/emulated/0/Roms').trim()
};

const AUDIO_RE = /\.(mp3|m4b|m4a|flac|ogg|opus|aac|wav)$/i;
const UA = 'hoerbuch-debrid/1.0';

function log(msg) { console.log(new Date().toISOString(), msg); }
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

async function httpJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch (err) {
    throw new Error('Ungültige API-Antwort (HTTP ' + res.status + '): ' + text.slice(0, 200));
  }
  if (!res.ok) {
    const api = body && (body.error || body.error_message || body.message);
    throw new Error('API-Fehler ' + res.status + ': ' + (typeof api === 'string' ? api : JSON.stringify(api)));
  }
  return body;
}

function formBody(obj) {
  return Object.keys(obj).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(String(obj[k]));
  }).join('&');
}

// ---------------- Anbieter ----------------

const realdebrid = {
  addMagnet: async function (magnet) {
    const r = await httpJson('https://api.real-debrid.com/rest/1.0/torrents/addMagnet', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({ magnet: magnet })
    });
    return String(r.id);
  },
  selectAll: async function (id) {
    await httpJson('https://api.real-debrid.com/rest/1.0/torrents/selectFiles/' + encodeURIComponent(id), {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({ files: 'all' })
    });
  },
  poll: async function (id) {
    const r = await httpJson('https://api.real-debrid.com/rest/1.0/torrents/info/' + encodeURIComponent(id), {
      headers: { 'Authorization': 'Bearer ' + API_KEY }
    });
    const paths = (r.files || []).filter(function (f) { return f.selected; }).map(function (f) { return f.path; });
    return {
      name: r.filename, status: r.status, progress: r.progress || 0,
      done: r.status === 'downloaded', links: r.links || [], paths: paths
    };
  },
  unrestrict: async function (link) {
    const r = await httpJson('https://api.real-debrid.com/rest/1.0/unrestrict/link', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({ link: link })
    });
    return r.download;
  }
};

const alldebrid = {
  base: function () { return 'https://api.alldebrid.net/v4/?agent=hoerbuch-debrid&apikey=' + encodeURIComponent(API_KEY); },
  addMagnet: async function (magnet) {
    const r = await httpJson(this.base() + '&action=magnet/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'magnets[]=' + encodeURIComponent(magnet)
    });
    const m = (r.data && r.data.magnets && (Array.isArray(r.data.magnets) ? r.data.magnets[0] : r.data.magnets)) || {};
    if (m.error) throw new Error('AllDebrid: ' + (m.error.message || 'Magnet abgelehnt'));
    return String(m.magnet_id);
  },
  selectAll: async function () {},
  poll: async function (id) {
    const r = await httpJson(this.base() + '&action=magnet/status&id=' + encodeURIComponent(id));
    const m = r.data && r.data.magnets ? r.data.magnets : {};
    if (m.status === 'ready') {
      try {
        const fr = await httpJson(this.base() + '&action=magnet/files&id=' + encodeURIComponent(id));
        m.files = (fr.data && fr.data.files) || [];
      } catch (err) { m.files = []; }
    }
    const pct = m.size ? Math.round(((m.downloaded || 0) / m.size) * 100) : (m.status === 'ready' ? 100 : 0);
    return {
      name: m.filename, status: m.status, progress: pct,
      done: m.status === 'ready', links: m.links || [],
      paths: (m.files || []).map(function (f) { return f.n; })
    };
  },
  unrestrict: async function (link) {
    try {
      const r = await httpJson(this.base() + '&action=link/unlock&link=' + encodeURIComponent(link));
      const d = r.data || {};
      if (typeof d.link === 'string') return d.link;
      if (d.link && typeof d.link.url === 'string') return d.link.url;
    } catch (err) { /* Link ist evtl. schon direkt nutzbar */ }
    return link;
  }
};

const torbox = {
  headers: function () { return { 'Authorization': 'Bearer ' + API_KEY }; },
  addMagnet: async function (magnet) {
    const fd = new FormData();
    fd.append('magnet', magnet);
    const r = await httpJson('https://api.torbox.app/v1/api/torrents/createTorrents', { method: 'POST', headers: this.headers(), body: fd });
    if (!r.data || !r.data.torrent_hash) throw new Error('TorBox: Magnet abgelehnt');
    return String(r.data.torrent_hash);
  },
  selectAll: async function (hash) {
    try {
      await httpJson('https://api.torbox.app/v1/api/torrents/requestImmediateDownload?torrent_hash=' + encodeURIComponent(hash) + '&useronds=false&allow_cache=true', { method: 'POST', headers: this.headers() });
    } catch (err) { /* nicht fatal */ }
  },
  poll: async function (hash) {
    const r = await httpJson('https://api.torbox.app/v1/api/torrents/myTorrentsList?bypass_cache=true', { headers: this.headers() });
    const list = (r.data && Array.isArray(r.data)) ? r.data : [];
    const t = list.find(function (x) { return x.torrent_hash === hash || x.hash === hash; });
    if (!t) return { name: '', status: 'queued', progress: 0, done: false, links: [], paths: [] };
    return {
      name: t.name, status: t.status, progress: t.progress || 0,
      done: t.status === 'completed' || t.status === 'cached',
      links: [], paths: [], torrentId: t.id
    };
  },
  unrestrict: async function (link) { return link; },
  fileList: async function (torrentId) {
    const r = await httpJson('https://api.torbox.app/v1/api/webdl/getWebdlList?torrent_id=' + encodeURIComponent(torrentId) + '&bypass_cache=true', { headers: this.headers() });
    const raw = (r.data && Array.isArray(r.data)) ? r.data : (r.data && Array.isArray(r.data.list)) ? r.data.list : [];
    return raw.map(function (f) {
      return { path: f.name || f.filename || '', url: f.download_link || f.link || f.url || '' };
    }).filter(function (f) { return f.url; });
  }
};

const PROVIDERS = { realdebrid: realdebrid, alldebrid: alldebrid, torbox: torbox };
const provider = PROVIDERS[PROVIDER] || realdebrid;

// ---------------- Dateien & Jobs ----------------

function sanitizeName(name) {
  const s = String(name || '').replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  return (s || 'Unbenannt').slice(0, 120);
}

function targetPathFor(bookName, relPath) {
  const book = sanitizeName(bookName);
  const parts = String(relPath || '').split('/').filter(Boolean).map(sanitizeName);
  if (parts.length > 1 && parts[0] === book) parts.shift();
  const rel = parts.length ? parts : [book + '.mp3'];
  return path.join(OUTPUT_DIR, book, ...rel);
}

async function saveResponse(res, target, job, label) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const total = Number(res.headers.get('content-length')) || 0;
  let received = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', function (chunk) {
    received += chunk.length;
    job.detail = label + ': ' + (total ? Math.round((received / total) * 100) + '%' : Math.round(received / 1048576) + ' MiB');
  });
  await pipeline(body, fs.createWriteStream(target));
  job.filesDone.push(path.relative(OUTPUT_DIR, target));
  return received;
}

async function downloadTo(url, target, job, label) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error('Download HTTP ' + res.status + ' für ' + label);
  return saveResponse(res, target, job, label);
}

async function absScan(refresh) {
  if (!ABS_TOKEN) { log('ABS-Scan uebersprungen: kein Token konfiguriert'); return { scanned: false, reason: 'kein Audiobookshelf-API-Token gesetzt' }; }
  const headers = { 'Authorization': 'Bearer ' + ABS_TOKEN };
  let libs;
  try {
    libs = await httpJson(ABS_URL + '/api/libraries', { headers: headers });
  } catch (err) {
    log('ABS-Scan gescheitert: ' + err.message);
    return { scanned: false, reason: 'Audiobookshelf nicht erreichbar (' + err.message + ')' };
  }
  const arr = Array.isArray(libs) ? libs : (libs.libraries || []);
  const lib = arr.find(function (l) { return l.mediaType === 'book'; }) || arr[0];
  if (!lib) { log('ABS-Scan gescheitert: keine Bibliothek gefunden'); return { scanned: false, reason: 'keine Bibliothek gefunden' }; }
  const res = await fetch(ABS_URL + '/api/libraries/' + lib.id + '/scan?refreshAll=' + (refresh ? '1' : '0'), { method: 'POST', headers: headers });
  if (!res.ok) throw new Error('Scan HTTP ' + res.status);
  log('ABS-Scan fuer Bibliothek "' + lib.name + '" gestartet');
  return { scanned: true, library: lib.name };
}

const jobs = [];
let seq = 0;
let botApi = null;

function newJob(link) {
  seq += 1;
  const job = {
    id: 'j' + Date.now() + '-' + seq,
    kind: /^magnet:/i.test(link) ? 'magnet' : 'url',
    input: link,
    state: 'queued',
    detail: '',
    progress: 0,
    name: '',
    filesDone: [],
    error: ''
  };
  jobs.unshift(job);
  if (jobs.length > 50) jobs.pop();
  log('Neuer Job ' + job.id + ' (' + job.kind + ')');
  return job;
}

async function runMagnetJob(job) {
  job.state = 'debrid';
  job.detail = 'Magnet wird an ' + PROVIDER + ' gesendet';
  const id = await provider.addMagnet(job.input);
  await provider.selectAll(id);
  job.state = 'waiting';
  job.detail = 'Debrid lädt den Torrent';
  let info;
  for (;;) {
    await sleep(POLL_MS);
    info = await provider.poll(id);
    if (info.name) job.name = info.name;
    job.progress = Math.round(info.progress || 0);
    job.detail = 'Debrid-Status: ' + info.status;
    if (info.done) break;
    if (info.status === 'error' || info.status === 'dead' || info.status === 'virus') {
      throw new Error('Debrid-Status: ' + info.status);
    }
  }
  let pairs = [];
  if (PROVIDER === 'torbox' && info.torrentId) {
    pairs = (await torbox.fileList(info.torrentId)).filter(function (f) { return AUDIO_RE.test(f.path); });
  } else {
    const links = info.links || [];
    const paths = info.paths || [];
    pairs = links.map(function (url, i) {
      return { url: url, path: paths[i] || ((job.name || 'hoerbuch') + '/datei-' + (i + 1) + '.mp3') };
    }).filter(function (p) { return AUDIO_RE.test(p.path); });
  }
  const FORMAT_PRIORITY = ['m4b', 'm4a', 'mp3', 'flac', 'opus', 'aac', 'wav', 'ogg'];
  const extOf = function (p) {
    const m = String(p.path || '').match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toLowerCase() : '';
  };
  let bestFormat = null;
  for (const ext of FORMAT_PRIORITY) {
    if (pairs.some(function (p) { return extOf(p) === ext; })) { bestFormat = ext; break; }
  }
  if (bestFormat) pairs = pairs.filter(function (p) { return extOf(p) === bestFormat; });

  if (!pairs.length) throw new Error('Keine Audiodateien in diesem Torrent gefunden');
  job.state = 'saving';
  let n = 0;
  for (const pair of pairs) {
    n += 1;
    const label = 'Datei ' + n + '/' + pairs.length;
    let direct = pair.url;
    try { direct = await provider.unrestrict(pair.url); } catch (err) { /* Original-Link nutzen */ }
    const target = targetPathFor(job.name || 'Hörbuch', pair.path);
    await downloadTo(direct, target, job, label);
    log('Job ' + job.id + ': gespeichert ' + target);
  }
  job.state = 'scanning';
  job.detail = 'Audiobookshelf-Scan';
  const scan = await absScan(false);
  job.detail = scan.scanned ? 'Fertig, Bibliothek "' + scan.library + '" wird gescannt' : 'Fertig (Scan übersprungen: ' + scan.reason + ')';
  job.state = 'done';
  job.progress = 100;
}

async function runUrlJob(job) {
  job.state = 'debrid';
  job.detail = 'Link wird über ' + PROVIDER + ' aufgelöst';
  let direct = job.input;
  try { direct = await provider.unrestrict(job.input); } catch (err) { /* direkt versuchen */ }
  job.state = 'saving';
  job.detail = 'Download wird gestartet';
  const res = await fetch(direct, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error('Download HTTP ' + res.status);
  let name = '';
  const cd = res.headers.get('content-disposition') || '';
  const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i);
  if (m) { try { name = decodeURIComponent(m[1]); } catch (err) { name = m[1]; } }
  if (!name) {
    const p = new URL(direct).pathname;
    try { name = decodeURIComponent(p.split('/').filter(Boolean).pop() || ''); } catch (err) {}
  }
  const base = (name || ('download-' + job.id)).replace(/\.[^.]+$/, '') || 'download';
  const file = AUDIO_RE.test(name) ? name : (base + '.mp3');
  const target = targetPathFor(file.replace(/\.[^.]+$/, '') || 'download', file);
  await saveResponse(res, target, job, file);
  log('Job ' + job.id + ': gespeichert ' + target);
  job.state = 'scanning';
  job.detail = 'Audiobookshelf-Scan';
  const scan = await absScan(false);
  job.detail = scan.scanned ? 'Fertig, Bibliothek "' + scan.library + '" wird gescannt' : 'Fertig (Scan übersprungen: ' + scan.reason + ')';
  job.state = 'done';
  job.progress = 100;
}

let working = false;
function work() {
  if (working) return;
  working = true;
  (async function () {
    for (;;) {
      const job = jobs.find(function (j) { return j.state === 'queued'; });
      if (!job) break;
      try {
        if (job.kind === 'magnet') await runMagnetJob(job);
        else await runUrlJob(job);
      } catch (err) {
        job.state = 'error';
        job.error = String((err && err.message) || err);
        log('Job ' + job.id + ' fehlgeschlagen: ' + job.error);
      }
      if (botApi && botApi.notifyJob) botApi.notifyJob(job);
    }
    working = false;
  })().catch(function (err) { working = false; log('Worker-Fehler: ' + err); });
}

// ---------------- Webserver ----------------

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let data = '';
    req.on('data', function (c) { data += c; if (data.length > 1000000) req.destroy(); });
    req.on('end', function () { resolve(data); });
    req.on('error', reject);
  });
}

const INDEX = path.join(__dirname, 'public', 'index.html');

const server = http.createServer(async function (req, res) {
  const url = new URL(req.url, 'http://localhost');
  function json(obj, code) {
    res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  }
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(INDEX).pipe(res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      json({
        provider: PROVIDER,
        apiKeyConfigured: Boolean(API_KEY),
        outputDir: OUTPUT_DIR,
        absConfigured: Boolean(ABS_TOKEN),
        jobs: jobs
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/add') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || '{}'); } catch (err) { data = {}; }
      const link = String((data && data.link) || '').trim();
      if (!link) return json({ error: 'Kein Magnet/Link angegeben' }, 400);
      const job = newJob(link);
      work();
      json({ job: job });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/fs') {
      const p = url.searchParams.get('path') || '/';
      let entries = [];
      let writable = false;
      let err = null;
      try {
        entries = fs.readdirSync(p, { withFileTypes: true }).map(function (e) {
          return { name: e.name, dir: e.isDirectory() };
        }).sort(function (a, b) {
          return (Number(b.dir) - Number(a.dir)) || a.name.localeCompare(b.name);
        });
        fs.accessSync(p, fs.constants.W_OK);
        writable = true;
      } catch (e) { err = String((e && e.message) || e); }
      json({ path: path.resolve(p), entries: entries, writable: writable, error: err });
      return;
    }
        var DL_ROOTS = function () {
      var roots = ['/storage/emulated/0/XboxLogs', '/storage/emulated/0/hoerbuch-debrid', '/storage/emulated/0/Audiobooks'];
      if (XBOX_CFG && XBOX_CFG.romDir) roots.push(XBOX_CFG.romDir);
      if (OUTPUT_DIR) roots.push(OUTPUT_DIR);
      return roots;
    };
    function dlResolve(p) {
      var abs = path.resolve(String(p || ''));
      var roots = DL_ROOTS();
      for (var i = 0; i < roots.length; i++) {
        var r0 = path.resolve(roots[i]);
        if (abs === r0 || abs.indexOf(r0 + path.sep) === 0) return abs;
      }
      return null;
    }
    if (req.method === 'GET' && url.pathname === '/api/download') {
      var absD = dlResolve(url.searchParams.get('path'));
      var asTxtD = url.searchParams.get('txt') === '1';
      if (!absD) return json({ error: 'Pfad nicht erlaubt (nur Roms, XboxLogs, Audiobooks, hoerbuch-debrid)' }, 403);
      var stD;
      try { stD = fs.statSync(absD); } catch (e) { return json({ error: 'Datei nicht gefunden' }, 404); }
      if (!stD.isFile()) return json({ error: 'Keine Datei' }, 400);
      var fnD = path.basename(absD).replace(/[^\w .()-]+/g, '_');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="' + fnD + (asTxtD ? '.txt' : '') + '"',
        'Content-Length': String(stD.size)
      });
      fs.createReadStream(absD).pipe(res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/file') {
      var absF = dlResolve(url.searchParams.get('path'));
      if (!absF) return json({ error: 'Pfad nicht erlaubt' }, 403);
      var stF;
      try { stF = fs.statSync(absF); } catch (e) { return json({ error: 'Datei nicht gefunden' }, 404); }
      if (!stF.isFile()) return json({ error: 'Keine Datei' }, 400);
      var maxF = 65536;
      var tailF = stF.size > maxF;
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'X-File-Size': String(stF.size), 'X-File-Tailed': tailF ? '1' : '0' });
      if (!tailF) { fs.createReadStream(absF).pipe(res); return; }
      fs.open(absF, 'r', function (e2, fd) {
        if (e2) { res.end('Fehler beim Lesen: ' + String(e2 && e2.message)); return; }
        var bF = Buffer.alloc(maxF);
        fs.read(fd, bF, 0, maxF, stF.size - maxF, function (e3, nF) {
          fs.close(fd, function () {});
          if (e3) { res.end('Fehler beim Lesen: ' + String(e3 && e3.message)); return; }
          res.end(bF.toString('utf8').slice(0, nF));
        });
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/upload') {
      const name = path.basename(String(url.searchParams.get('name') || 'upload.bin')).replace(/[^A-Za-z0-9._ -]+/g, '_');
      const sub = require('./systems').romFolderFor(name);
      const dir = path.join(XBOX_CFG.romDir, sub || '');
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, name);
      await new Promise(function (resolve, reject) {
        const ws = fs.createWriteStream(target);
        req.on('error', reject);
        ws.on('error', reject);
        ws.on('finish', resolve);
        req.pipe(ws);
      });
      const size = fs.statSync(target).size;
      log('Upload empfangen: ' + target + ' (' + size + ' Bytes)');
      json({ ok: true, message: 'Gespeichert als ' + name + ' (' + Math.round(size / 1048576) + ' MiB) in ' + (sub ? XBOX_CFG.romDir + '/' + sub : XBOX_CFG.romDir) });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/xbox/delete') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || '{}'); } catch (err) { data = {}; }
      const sub = String((data && data.path) || '').trim();
      const pfn = String((data && data.package) || '').trim();
      const folder = String((data && data.folder) || 'LocalAppData').trim() || 'LocalAppData';
      if (!sub || !pfn) return json({ error: 'Zu loeschender Pfad und Paket fehlen' }, 400);
      try { json(await xboxApi.deleteTree(XBOX_CFG, folder, pfn, sub)); } catch (err) { json({ error: String((err && err.message) || err) }, 500); }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/scfiles') {
      const scBody = await readBody(req);
      let scData;
      try { scData = JSON.parse(scBody || '{}'); } catch (err) { scData = {}; }
      const scMode = String((scData && scData.mode) || 'full');
      const scExe = 'jdk25\\bin\\java.exe';
      const scCp = 'lod-game-ab5dfe5ba6d4c07464a2f0e67985b9e77e2f7bdb.jar;libs/mod-loader-4.3.5.jar;libs/script-recompiler-0.7.11.jar;libs/mogul-dabas-0.0.1.jar;libs/log4j-core-2.26.1.jar;libs/log4j-api-2.26.1.jar;libs/jansi-2.4.3.jar;libs/lwjgl-assimp-3.4.3.jar;libs/lwjgl-mimalloc-3.4.3.jar;libs/lwjgl-openal-3.4.3.jar;libs/lwjgl-opengl-3.4.3.jar;libs/lwjgl-opengles-3.4.3.jar;libs/lwjgl-opus-3.4.3.jar;libs/lwjgl-sdl-3.4.3.jar;libs/lwjgl-shaderc-3.4.3.jar;libs/lwjgl-spvc-3.4.3.jar;libs/lwjgl-stb-3.4.3.jar;libs/lwjgl-3.4.3.jar;libs/joml-1.10.8.jar;libs/discord-game-sdk4j-v1.0.0.jar;libs/gson-2.13.2.jar;libs/slugify-3.0.7.jar;libs/fastutil-8.5.15.jar;libs/json-20250107.jar;libs/opencsv-5.9.jar;libs/java-diff-utils-4.15.jar;libs/commons-io-2.18.0.jar;libs/jsr305-3.0.2.jar;libs/jna-5.16.0.jar;libs/javacv-1.5.13.jar;libs/ffmpeg-8.0.1-1.5.13-windows-x86_64.jar;libs/ffmpeg-8.0.1-1.5.13.jar;libs/javafx-fxml-21.0.1-win.jar;libs/javafx-controls-21.0.1-win.jar;libs/antlr4-4.13.2.jar;libs/jspecify-1.0.0.jar;libs/biz.aQute.bnd.annotation-7.1.0.jar;libs/error_prone_annotations-2.41.0.jar;libs/org.osgi.annotation.bundle-2.0.0.jar;libs/org.osgi.annotation.versioning-1.1.2.jar;libs/kotlin-stdlib-jdk8-1.8.20.jar;libs/commons-text-1.11.0.jar;libs/commons-lang3-3.13.0.jar;libs/commons-beanutils-1.9.4.jar;libs/commons-collections4-4.4.jar;libs/opencv-4.13.0-1.5.13.jar;libs/openblas-0.3.31-1.5.13.jar;libs/flycapture-2.13.3.31-1.5.9.jar;libs/libdc1394-2.2.6-1.5.9.jar;libs/libfreenect-0.5.7-1.5.9.jar;libs/libfreenect2-0.2.0-1.5.9.jar;libs/librealsense-1.12.4-1.5.9.jar;libs/librealsense2-2.53.1-1.5.9.jar;libs/videoinput-0.200-1.5.9.jar;libs/artoolkitplus-2.3.1-1.5.13.jar;libs/tesseract-5.5.2-1.5.13.jar;libs/leptonica-1.87.0-1.5.13.jar;libs/javacpp-1.5.13.jar;libs/javafx-graphics-21.0.1-win.jar;libs/antlr4-runtime-4.13.2.jar;libs/ST4-4.3.4.jar;libs/antlr-runtime-3.5.3.jar;libs/org.abego.treelayout.core-1.0.3.jar;libs/icu4j-72.1.jar;libs/org.osgi.resource-1.0.0.jar;libs/org.osgi.service.serviceloader-1.0.0.jar;libs/kotlin-stdlib-jdk7-1.8.20.jar;libs/kotlin-stdlib-1.8.20.jar;libs/commons-logging-1.2.jar;libs/commons-collections-3.2.2.jar;libs/javafx-base-21.0.1-win.jar;libs/kotlin-stdlib-common-1.8.20.jar;libs/annotations-13.0.jar;libs/lwjgl-assimp-3.4.3-natives-windows.jar;libs/lwjgl-mimalloc-3.4.3-natives-windows.jar;libs/lwjgl-openal-3.4.3-natives-windows.jar;libs/lwjgl-opengl-3.4.3-natives-windows.jar;libs/lwjgl-opengl-3.4.3-natives-linux.jar;libs/lwjgl-opengles-3.4.3-natives-windows.jar;libs/lwjgl-opus-3.4.3-natives-windows.jar;libs/lwjgl-sdl-3.4.3-natives-windows.jar;libs/lwjgl-shaderc-3.4.3-natives-windows.jar;libs/lwjgl-spvc-3.4.3-natives-windows.jar;libs/lwjgl-stb-3.4.3-natives-windows.jar;libs/lwjgl-stb-3.4.3-natives-linux.jar;libs/lwjgl-glfw-3.4.3.jar;libs/lwjgl-glfw-3.4.3-natives-linux.jar;libs/lwjgl-3.4.3-natives-windows.jar;libs/lwjgl-3.4.3-natives-linux.jar;libs/reflections-0.10.2.jar;libs/semver4j-3.1.0.jar;libs/slf4j-nop-2.0.7.jar;libs/commons-cli-1.6.0.jar;libs/disruptor-3.4.4.jar;libs/javassist-3.28.0-GA.jar;libs/slf4j-api-2.0.7.jar';
      const scArgs = (scMode === 'version') ? '-version' : ('-Djoml.fastmath -Djoml.sinLookup -Djoml.useMathFma --add-opens java.base/java.util=ALL-UNNAMED --add-exports java.base/jdk.internal.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED -cp ' + scCp + ' legend.game.MainWindows -Xmx2G -ea');
      try {
        fs.mkdirSync(XBOX_CFG.romDir, { recursive: true });
        fs.writeFileSync(path.join(XBOX_CFG.romDir, 'tiramisu_exe.txt'), scExe);
        fs.writeFileSync(path.join(XBOX_CFG.romDir, 'tiramisu_args.txt'), scArgs);
        json({ ok: true, message: 'tiramisu_exe.txt + tiramisu_args.txt im ROM-Ordner' + (scMode === 'version' ? ' (Args: nur -version, Diagnosemodus)' : '') + '. Beide per Xbox-Pusher in den SC-Spieleordner schieben (Ziel z.B. games/severedchains).' });
      } catch (err) { json({ error: String((err && err.message) || err) }, 500); }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/xbox/launch') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || '{}'); } catch (err) { data = {}; }
      const pfn = String((data && data.package) || '').trim();
      const family = String((data && data.family) || '').trim();
      const rid = String((data && data.rid) || '').trim();
      if (!pfn) return json({ error: 'Paket fehlt' }, 400);
      try { json(await xboxApi.launchApp(XBOX_CFG, rid, family, pfn)); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/xbox/kill') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || '{}'); } catch (err) { data = {}; }
      const pfn = String((data && data.package) || '').trim();
      if (!pfn) return json({ error: 'Paket fehlt' }, 400);
      try { json(await xboxApi.killApp(XBOX_CFG, pfn)); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/xbox/ps') {
      try { json(await xboxApi.runningApps(XBOX_CFG)); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/xbox/screenshot') {
      try {
        const shotFile = await xboxApi.screenshot(XBOX_CFG, path.join(__dirname, '.shot-' + Date.now() + '.png'));
        const data = fs.readFileSync(shotFile);
        try { fs.unlinkSync(shotFile); } catch (e) {}
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
        res.end(data);
      } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/xbox/uninstall') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || '{}'); } catch (err) { data = {}; }
      const pfn = String((data && data.package) || '').trim();
      if (!pfn) return json({ error: 'Paket fehlt' }, 400);
      try { json(await xboxApi.uninstallApp(XBOX_CFG, pfn)); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/xbox/read') {
      const pfn = url.searchParams.get('package') || '';
      const folder = url.searchParams.get('folder') || 'LocalAppData';
      const sub = url.searchParams.get('path') || '';
      const name = url.searchParams.get('name') || '';
      if (!pfn || !name) return json({ error: 'Paket und Dateiname fehlen' }, 400);
      try { json(await xboxApi.readFile(XBOX_CFG, folder, pfn, sub, name)); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/xbox/logs') {
      const pfn = url.searchParams.get('package') || '';
      if (!pfn) return json({ error: 'Paket fehlt' }, 400);
      if (!XBOX_CFG.host) return json({ error: 'Xbox nicht konfiguriert (Host unter Einstellungen)' }, 400);
      try { json(await xboxApi.pullLogs(XBOX_CFG, pfn)); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/xbox/knownfolders') {
      if (!XBOX_CFG.host) return json({ error: 'Xbox nicht konfiguriert (Host unter Einstellungen)' }, 400);
      try { json(await xboxApi.listKnownFolders(XBOX_CFG)); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/xbox/apps') {
      if (!XBOX_CFG.host) return json({ error: 'Xbox nicht konfiguriert (Host unter Einstellungen)' }, 400);
      try { json(await xboxApi.listApps(XBOX_CFG)); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/xbox/files') {
      try { json(await xboxApi.listFiles(XBOX_CFG, url.searchParams.get('folder') || 'LocalAppData', url.searchParams.get('package') || '', url.searchParams.get('path') || '')); } catch (err) { json({ error: String((err && err.message) || err) }, 502); }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/xbox/push') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || '{}'); } catch (err) { data = {}; }
      const source = String((data && data.source) || '').trim();
      const pfn = String((data && data.package) || '').trim();
      const dest = String((data && data.path) || '').trim();
      const makePath = Boolean(data && data.makePath);
      const folder = String((data && data.folder) || 'LocalAppData').trim() || 'LocalAppData';
      if (!source || !pfn) return json({ error: 'Quelle und Ziel-Paket fehlen' }, 400);
      try { json(await xboxApi.pushPath(XBOX_CFG, source, pfn, dest, makePath, folder)); } catch (err) { json({ error: String((err && err.message) || err) }, 500); }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/xbox/install') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || '{}'); } catch (err) { data = {}; }
      const source = String((data && data.source) || '').trim();
      if (!source) return json({ error: 'Quelldatei fehlt' }, 400);
      const files = [source];
      try {
        const sib = fs.readdirSync(path.dirname(source)) || [];
        for (const s of sib) {
          const full = path.join(path.dirname(source), s);
          if (full === source) continue;
          if (/^Microsoft\..+\.(appx|appxbundle)$/i.test(s) || /\.cer$/i.test(s)) files.push(full);
        }
      } catch (err) {}
      try { json(await xboxApi.installAppx(XBOX_CFG, files)); } catch (err) { json({ error: String((err && err.message) || err) }, 500); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/settings') {
      json({
        provider: PROVIDER,
        outputDir: OUTPUT_DIR,
        apiKeySet: Boolean(API_KEY),
        absTokenSet: Boolean(ABS_TOKEN),
        tgTokenSet: Boolean(BOT_CFG.token),
        tgChatId: BOT_CFG.chatId,
        xboxMac: BOT_CFG.xboxMac,
        xboxBroadcast: BOT_CFG.xboxBroadcast,
        xboxHost: XBOX_CFG.host,
        romDir: XBOX_CFG.romDir,
        xboxUserSet: Boolean(XBOX_CFG.user),
        xboxPassSet: Boolean(XBOX_CFG.pass)
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body || '{}'); } catch (err) { data = {}; }
      const map = { tgToken: 'tgToken', tgChatId: 'tgChatId', xboxMac: 'xboxMac', xboxBroadcast: 'xboxBroadcast', xboxHost: 'xboxHost', xboxUser: 'xboxUser', xboxPass: 'xboxPass', romDir: 'romDir' };
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (err) {}
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
      let changed = 0;
      for (const k of Object.keys(map)) {
        if (data && Object.prototype.hasOwnProperty.call(data, k)) {
          const v = String(data[k] || '').trim();
          if (v) cfg[map[k]] = v;
          else delete cfg[map[k]];
          changed += 1;
        }
      }
      if (!changed) return json({ error: 'Nichts zu speichern' }, 400);
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
      log('Einstellungen gespeichert, Dienst startet neu');
      json({ ok: true, restart: true, note: 'Gespeichert. Der Dienst startet in Kuerze neu, die Seite laedt gleich wieder.' });
      setTimeout(function () { process.exit(0); }, 900);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/scan') {
      json(await absScan(url.searchParams.get('refresh') === '1'));
      return;
    }
    json({ error: 'Nicht gefunden' }, 404);
  } catch (err) {
    json({ error: String((err && err.message) || err) }, 500);
  }
});

const xboxApi = require('./xbox');

// ---------------- Telegram-Bot ----------------
try {
  botApi = require('./bot')({
    addJob: newJob,
    kick: work,
    absScan: absScan,
    jobs: jobs,
    info: { provider: PROVIDER, outputDir: OUTPUT_DIR },
    botCfg: BOT_CFG,
    romDir: XBOX_CFG.romDir
  });
} catch (err) {
  log('Telegram-Bot konnte nicht gestartet werden: ' + ((err && err.message) || err));
}

server.listen(PORT, function () {
  log('hoerbuch-debrid läuft auf Port ' + PORT + ' (Anbieter: ' + PROVIDER + ', Ziel: ' + OUTPUT_DIR + ')');
  if (!API_KEY) log('WARNUNG: Kein Debrid-API-Key konfiguriert (config.json oder HD_API_KEY).');
  if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
});

// Temporaere SSH-Deploy-Key-Diagnose, siehe sshcheck.js
try { require('./sshcheck'); } catch (e) { console.log('[sshcheck] FEHLER beim Laden:', e && e.message); }
