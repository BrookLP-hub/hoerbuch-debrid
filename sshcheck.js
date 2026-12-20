// Temporaere Diagnose: Kann das Homedroid-Deployment private Repos per SSH-Deploy-Key klonen?
// Wird beim Start ausgefuehrt, loggt nur mit Prefix [sshcheck]. Kein neuer Endpoint,
// keine Angriffsflaeche. Verschwindet mit dem alten Repo.
//
// Ablauf:
//  1. Boot: Umgebung + Binaries pruefen, Schluesselpaar erzeugen (persistent im
//     Shared-Storage), Public-Key ins Log -> als Deploy-Key ins GitHub-Repo legen.
//  2. Naechster Start (Schluessel existiert): Clone-Test gegen Vibe-Brook-Public.
const { exec } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function log() {
  const parts = [];
  for (let i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
  console.log('[sshcheck]', parts.join(' '));
}

function run(cmd, opts, cb) {
  exec(cmd, opts, function (err, stdout, stderr) {
    log('$ ' + cmd);
    log('  exit=' + (err ? err.code : 0));
    const o = (stdout || '').trim();
    const e = (stderr || '').trim();
    if (o) log('  out: ' + o.split('\n').slice(0, 6).join(' | ').slice(0, 600));
    if (e) log('  err: ' + e.split('\n').slice(0, 6).join(' | ').slice(0, 600));
    if (cb) cb(err, stdout, stderr);
  });
}

setTimeout(function () {
  try {
    log('start');
    let uid = '?';
    try { uid = os.userInfo().uid; } catch (e) {}
    log('HOME=' + (process.env.HOME || '(unset)'), 'cwd=' + process.cwd(), 'tmpdir=' + os.tmpdir(), 'uid=' + uid);

    run('git --version', {});
    run('ssh -V', {});
    run('command -v ssh ssh-keygen git', {});

    const shared = '/storage/emulated/0/hoerbuch-debrid/ssh';
    let keyDir = null;
    try {
      fs.mkdirSync(shared, { recursive: true });
      keyDir = shared;
    } catch (e) {
      log('shared-storage mkdir FEHLER: ' + (e && e.message));
    }
    if (!keyDir) {
      try {
        fs.mkdirSync(path.join(os.homedir(), '.ssh'), { recursive: true });
        keyDir = path.join(os.homedir(), '.ssh');
      } catch (e) {
        log('home-.ssh mkdir FEHLER: ' + (e && e.message));
      }
    }

    if (keyDir === shared) {
      try {
        const p = path.join(shared, 'permtest');
        fs.writeFileSync(p, 'x');
        log('permtest mode=' + (fs.statSync(p).mode & 511).toString(8));
        try {
          fs.chmodSync(p, 384);
          log('nach chmod 600 mode=' + (fs.statSync(p).mode & 511).toString(8));
        } catch (e) {
          log('chmod FEHLER: ' + (e && e.message));
        }
        fs.unlinkSync(p);
      } catch (e) {
        log('permtest FEHLER: ' + (e && e.message));
      }
    }

    const keyPath = keyDir ? path.join(keyDir, 'id_ed25519_homedroid') : null;
    const keyExisted = keyPath ? fs.existsSync(keyPath) : false;
    log('keyDir=' + keyDir, 'keyExisted=' + keyExisted);

    function afterKey() {
      try {
        const mode = fs.statSync(keyPath).mode & 511;
        log('key mode=' + mode.toString(8));
        try {
          fs.chmodSync(keyPath, 384);
          log('key nach chmod mode=' + (fs.statSync(keyPath).mode & 511).toString(8));
        } catch (e) {
          log('key chmod FEHLER: ' + (e && e.message));
        }
      } catch (e) {
        log('key stat FEHLER: ' + (e && e.message));
      }
      let pub = '';
      try { pub = fs.readFileSync(keyPath + '.pub', 'utf8').trim(); } catch (e) {}
      log('PUBKEY: ' + pub);

      if (keyExisted) {
        const env = Object.assign({}, process.env, {
          GIT_SSH_COMMAND: 'ssh -i "' + keyPath + '" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="' + path.join(os.tmpdir(), 'sshcheck_known_hosts') + '"'
        });
        run('rm -rf /tmp/sshtest && git clone --depth 1 git@github.com:BrookLP-hub/Vibe-Brook-Public.git /tmp/sshtest && ls /tmp/sshtest', { env: env, timeout: 60000 }, function (err) {
          log(err ? 'CLONE-TEST FEHLGESCHLAGEN' : 'CLONE-TEST ERFOLGREICH');
          log('ende');
        });
      } else {
        log('KEY NEU ERZEUGT. PUBKEY oben als Deploy-Key ins GitHub-Repo legen, dann Deployment neu starten (Redeploy).');
        log('ende');
      }
    }

    if (keyPath && !keyExisted) {
      run('ssh-keygen -t ed25519 -N "" -C "homedroid-hoerbuch-deploy" -f "' + keyPath + '"', { timeout: 30000 }, function (err) {
        if (err) { log('ssh-keygen FEHLER'); log('ende'); return; }
        afterKey();
      });
    } else if (keyPath) {
      afterKey();
    } else {
      log('Kein persistenter Schluesselordner verfuegbar.');
      log('ende');
    }
  } catch (e) {
    log('DIAGNOSE FEHLER: ' + (e && e.message));
  }
}, 3000);

module.exports = {};
