'use strict';

// Telegram-Fernsteuerung fuer hoerbuch-debrid (optional).
// Aktiviert sich nur, wenn TG_TOKEN gesetzt ist. Keine Abhaengigkeiten, Node >= 18.
// Nimmt Magnet-/Download-Links an, meldet fertige Jobs als Push und kann per
// Wake-on-LAN die Xbox aufwecken.

const dgram = require('dgram');

const TG_TOKEN = String(process.env.TG_TOKEN || process.env.HD_TG_TOKEN || '').trim();
const TG_CHAT_ID = String(process.env.TG_CHAT_ID || process.env.HD_TG_CHAT_ID || '').trim();
const XBOX_MAC = String(process.env.XBOX_MAC || process.env.HD_XBOX_MAC || '').trim();
const XBOX_BROADCAST = process.env.XBOX_BROADCAST || '192.168.1.255';

function log(msg) { console.log(new Date().toISOString(), '[bot]', msg); }
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

function api(method, payload) {
  return fetch('https://api.telegram.org/bot' + TG_TOKEN + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).then(function (res) { return res.json(); });
}

async function send(chatId, text) {
  try {
    await api('sendMessage', { chat_id: chatId, text: text });
  } catch (err) {
    log('sendMessage fehlgeschlagen: ' + ((err && err.message) || err));
  }
}

function wakeOnLan(mac) {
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
    s.send(buf, 0, buf.length, 9, XBOX_BROADCAST, function () { s.close(); });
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
  if (!TG_TOKEN) {
    log('deaktiviert (TG_TOKEN nicht gesetzt)');
    return null;
  }
  log('aktiviert' + (TG_CHAT_ID ? ' (freigegeben: User ' + TG_CHAT_ID + ')' : ' (ACHTUNG: TG_CHAT_ID nicht gesetzt, der Bot antwortet jedem)'));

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
          if (!msg || !msg.text) continue;
          const fromId = String((msg.from && msg.from.id) || '');
          if (TG_CHAT_ID && fromId !== TG_CHAT_ID) {
            log('ignoriere Nachricht von User ' + fromId);
            continue;
          }
          notifyChat = String(msg.chat.id);
          await handle(msg.text.trim(), String(msg.chat.id), fromId);
        }
      } catch (err) {
        log('getUpdates fehlgeschlagen: ' + ((err && err.message) || err));
        await sleep(5000);
      }
    }
  }

  async function handle(text, chatId, fromId) {
    try {
      if (text === '/start' || text === '/help' || text === 'help') {
        await send(chatId, 'Ich bin dein Hörbuch-Downloader.\n\nSende mir einen Magnet- oder Download-Link, er landet in der Audiobookshelf-Bibliothek und du bekommst hier eine Meldung, wenn er fertig ist.\n\n/status - Jobs und Konfiguration\n/scan - Bibliotheks-Scan anstoßen\n/xbox - Xbox per Wake-on-LAN aufwecken\n/id - deine User-ID anzeigen');
        return;
      }
      if (text === '/id') {
        await send(chatId, 'Deine Telegram-User-ID: ' + fromId + '\n(als TG_CHAT_ID im Deployment eintragen, dann höre ich nur auf dich)');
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
          await send(chatId, 'Keine XBOX_MAC konfiguriert (im Deployment als XBOX_MAC eintragen, z.B. AA:BB:CC:DD:EE:FF).');
          return;
        }
        wakeOnLan(XBOX_MAC);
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
        send(notifyChat, 'Hoerbuch fertig: ' + (job.name || '(ohne Titel)') + (job.detail ? '\n' + job.detail : ''));
      } else if (job.state === 'error') {
        send(notifyChat, 'Job fehlgeschlagen: ' + (job.name || job.id) + '\n' + job.error);
      }
    }
  };
};
