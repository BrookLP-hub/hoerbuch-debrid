'use strict';

// Telegram-Fernsteuerung fuer hoerbuch-debrid (optional).
// Liest seine Konfiguration aus ctx.botCfg (Env oder config.json).
// Keine Abhaengigkeiten, Node >= 18.

const dgram = require('dgram');
const fs = require('fs');
const path = require('path');

function log(msg) { console.log(new Date().toISOString(), '[bot]', msg); }
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

function wakeOnLan(mac, broadcast) {
  const clean = String(mac).replace(/[^0-9a-fA-F]/g, '');
  if (clean.length !== 12) throw new Error('MAC-Adresse ist ungueltig');
  const buf = Buffer.alloc(102);
  buf.fill(0xff, 0, 6);
  const bytes = [];
  for (let i = 0; i < 6; i++) bytes.push(parseInt(clean.substr(i * 2, 2), 16));
  for (let i = 0; i < 16; i++) {
    for (let j = 0; j < 6; j++) buf[6 + i * 6 + j] = bytes[j];
  }
  const s = dgram.createSocket('udp4');
  s.on('error', function (err) {
    log('WoL-Fehler: ' + ((err && err.message) || err));
    try { s.close(); } catch (e) {}
  });
  s.bind(function () {
    s.setBroadcast(true);
    s.send(buf, 0, buf.length, 9, broadcast, function () { s.close(); });
  });
}

const STATE_NAMES = {
  queued: 'wartet', debrid: 'an Debrid gesendet', waiting: 'Debrid laedt',
  saving: 'speichert', scanning: 'Scan', done: 'fertig', error: 'Fehler'
};

function jobLine(j) {
  let line = (j.name || '(ohne Titel)') + ' [' + (STATE_NAMES[j.state] || j.state) + ']';
  if (j.error) line += ' - ' + j.error;
  return line;
}

module.exports = function start(ctx) {
  const cfg = ctx.botCfg || {};
  const TG_TOKEN = String(cfg.token || '').trim();
  const TG_CHAT_ID = String(cfg.chatId || '').trim();
  const XBOX_MAC = String(cfg.xboxMac || '').trim();
  const XBOX_BROADCAST = String(cfg.xboxBroadcast || '192.168.1.255').trim() || '192.168.1.255';

  function log2(msg) { console.log(new Date().toISOString(), '[bot]', msg); }

  if (!TG_TOKEN) { log2('deaktiviert (kein Bot-Token gesetzt)'); return null; }
  log2('aktiviert' + (TG_CHAT_ID ? ' (freigegeben: User ' + TG_CHAT_ID + ')' : ' (ACHTUNG: keine Chat-ID gesetzt, der Bot antwortet jedem)'));

  function api(method, payload) {
    return fetch('https://api.telegram.org/bot' + TG_TOKEN + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) { return res.json(); });
  }

  async function send(chatId, text) {
    try { await api('sendMessage', { chat_id: chatId, text: text }); }
    catch (err) { log2('sendMessage fehlgeschlagen: ' + ((err && err.message) || err)); }
  }

  let offset = 0;
  let notifyChat = TG_CHAT_ID || '';

  async function loop() {
    for (;;) {
      try {
        const res = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/getUpdates?timeout=25&offset=' + offset);
        const data = await res.json();
        const updates = (data && data.result) || [];
        for (const u of updates) {
          if (u.update_id >= offset) offset = u.update_id + 1;
          const msg = u.message;
          if (!msg) continue;
          const fromId = String((msg.from && msg.from.id) || '');
          if (TG_CHAT_ID && fromId !== TG_CHAT_ID) {
            log2('ignoriere Nachricht von User ' + fromId);
            continue;
          }
          notifyChat = String(msg.chat.id);
          await handle(msg, String(msg.chat.id), fromId);
        }
      } catch (err) {
        log2('getUpdates fehlgeschlagen: ' + ((err && err.message) || err));
        await sleep(5000);
      }
    }
  }

  async function handle(msg, chatId, fromId) {
    const text = (msg.text || '').trim();
    try {
      if (msg.document) {
        const doc = msg.document;
        const safe = path.basename(String(doc.file_name || ('datei-' + Date.now()))).replace(/[^A-Za-z0-9._-]+/g, '_');
        await send(chatId, 'Lade ' + safe + ' (' + Math.round((doc.file_size || 0) / 1048576) + ' MiB) auf den Homedroid...');
        try {
          const gf = await api('getFile', { file_id: doc.file_id });
          if (!gf || !gf.result || !gf.result.file_path) throw new Error('getFile fehlgeschlagen');
          const res2 = await fetch('https://api.telegram.org/file/bot' + TG_TOKEN + '/' + gf.result.file_path);
          if (!res2.ok) throw new Error('Download HTTP ' + res2.status);
          const buf = Buffer.from(await res2.arrayBuffer());
          const sub = require('./systems').romFolderFor(safe);
          const dir = path.join(ctx.romDir || '/storage/emulated/0/Roms', sub || '');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, safe), buf);
          log2('Datei empfangen: ' + dir + '/' + safe + ' (' + buf.length + ' Bytes)');
          await send(chatId, 'Gespeichert: ' + dir + '/' + safe + (sub ? ' (auto-sortiert nach ' + sub + ')' : '') + '\nJetzt in der Web-UI (Xbox-Pusher) auf die Konsole schieben.');
        } catch (e2) {
          await send(chatId, 'Fehler beim Speichern: ' + ((e2 && e2.message) || e2) + '\nHinweis: Telegram-Bots koennen Dateien bis 20 MiB laden. Groessere Dateien bitte ueber die Web-UI hochladen.');
        }
        return;
      }
      if (text === '/start' || text === '/help' || text === 'help') {
        await send(chatId, 'Ich bin dein Hörbuch-Downloader.\n\nSende mir einen Magnet- oder Download-Link, er landet in der Audiobookshelf-Bibliothek und du bekommst hier eine Meldung, wenn er fertig ist.\n\n/status - Jobs und Konfiguration\n/scan - Bibliotheks-Scan anstoßen\n/xbox - Xbox per Wake-on-LAN aufwecken\n/id - deine User-ID anzeigen');
        return;
      }
      if (text === '/id') {
        await send(chatId, 'Deine Telegram-User-ID: ' + fromId + '\nDiese im Web-UI des Downloaders unter Einstellungen als Chat-ID eintragen, dann höre ich nur auf dich.');
        return;
      }
      if (text === '/status') {
        const jobs = ctx.jobs || [];
        let t = 'Anbieter: ' + ctx.info.provider + '\nZiel: ' + ctx.info.outputDir + '\n';
        if (!jobs.length) t += 'Keine Jobs.';
        else t += 'Jobs:\n' + jobs.slice(0, 10).map(jobLine).join('\n');
        await send(chatId, t);
        return;
      }
      if (text === '/scan') {
        const r = await ctx.absScan(false);
        await send(chatId, r.scanned ? 'Bibliothek "' + r.library + '" wird gescannt.' : 'Scan nicht moeglich: ' + r.reason);
        return;
      }
      if (text === '/xbox') {
        if (!XBOX_MAC) {
          await send(chatId, 'Keine Xbox-MAC konfiguriert (im Web-UI des Downloaders unter Einstellungen eintragen).');
          return;
        }
        wakeOnLan(XBOX_MAC, XBOX_BROADCAST);
        await send(chatId, 'Magic Packet an ' + XBOX_MAC + ' gesendet.');
        return;
      }
      if (/^(magnet:|https?:\/\/)/i.test(text)) {
        const job = ctx.addJob(text);
        ctx.kick();
        await send(chatId, 'Aufgenommen (' + (job.kind === 'magnet' ? 'Magnet' : 'Link') + ', Job ' + job.id + '). Es kommt eine Meldung, wenn er fertig ist.');
        return;
      }
      await send(chatId, 'Sende mir einen Magnet- oder Download-Link, oder /help.');
    } catch (err) {
      await send(chatId, 'Fehler: ' + ((err && err.message) || err));
    }
  }

  loop();

  return {
    notifyJob: function (job) {
      if (!notifyChat) return;
      if (job.state === 'done') {
        send(notifyChat, 'Hörbuch fertig: ' + (job.name || '(ohne Titel)') + (job.detail ? '\n' + job.detail : ''));
      } else if (job.state === 'error') {
        send(notifyChat, 'Job fehlgeschlagen: ' + (job.name || job.id) + '\n' + job.error);
      }
    }
  };
};
