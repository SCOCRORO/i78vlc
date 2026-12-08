'use strict';
/**
 * daemon.js - idrive78-player-d systemd service.
 * Exposes JSON Lines over /run/idrive78-player/ctl.sock (mode 0660).
 * Scans USB sticks read-only and supervises idrive78-player-engine child process.
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const usb = require('./usb_scanner.js');

const SOCK_PATH = process.env.IDRIVE78_CTL_SOCK || '/run/idrive78-player/ctl.sock';
const ENGINE_BIN = process.env.IDRIVE78_ENGINE_BIN || '/var/opt/idrive78-player-d/current/idrive78-player-engine';
const FRAME_FILE = process.env.IDRIVE78_FRAME_FILE || '/dev/shm/mgu-video-idrive78';
const APP_ID = 'idrive78_player';

let child = null;
let activeClient = null;
let stopTimer = null;
/* Each play gets a number; a start whose turn came after a newer play was asked for does nothing. Without it, two
 * plays while the old engine was still exiting both waited on that exit and both spawned: two engines writing to
 * the same frame file and the same SmartX PCM. */
let playSeq = 0;
/* Only USB media, read-only (AGENTS.md 5): an absolute path under these roots, no symlink anywhere in it. */
const MEDIA_ROOTS = (process.env.IDRIVE78_USB_ROOTS ? process.env.IDRIVE78_USB_ROOTS.split(':') : ['/media', '/run/media', '/mnt/usb'])
    .filter(function (r) { return r && path.isAbsolute(r); });

function checkSource(src) {
    if (typeof src !== 'string' || !src || src.indexOf('\0') >= 0) return 'missing source';
    if (!path.isAbsolute(src) || path.normalize(src) !== src) return 'source must be a plain absolute path';
    if (!MEDIA_ROOTS.some(function (r) { return src.indexOf(r.replace(/\/+$/, '') + '/') === 0; })) return 'source outside the USB media roots';
    let real;
    try { real = fs.realpathSync(src); } catch (e) { return 'source not found'; }
    if (real !== src) return 'source goes through a symlink';
    try { if (!fs.lstatSync(src).isFile()) return 'source is not a regular file'; } catch (e) { return 'source not found'; }
    return null;
}

function log(msg) {
    process.stderr.write('[idrive78-player-d] ' + msg + '\n');
}

function resolveAppGid() {
    const candidates = [
        '/var/opt/public/oap/oap_12201/data/apps/' + APP_ID + '.json',
        '/var/opt/public/oap/oap_21001/data/apps/' + APP_ID + '.json',
    ];
    for (let i = 0; i < candidates.length; i++) {
        try {
            const j = JSON.parse(fs.readFileSync(candidates[i], 'utf8'));
            if (typeof j.gid === 'number') return j.gid;
            if (typeof j.uid === 'number') return j.uid;
        } catch (_) {}
    }
    return null;
}

function send(sock, obj) {
    if (!sock || sock.destroyed || !sock.writable) return;
    try { sock.write(JSON.stringify(obj) + '\n'); } catch (_) {}
}

function writeEngine(line) {
    if (child && child.stdin && child.stdin.writable) {
        try { child.stdin.write(line + '\n'); } catch (_) {}
    }
}

function cleanupFrameFile() {
    try { fs.unlinkSync(FRAME_FILE); } catch (_) {}
}

function stopEngine(cb) {
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
    if (!child) {
        cleanupFrameFile();
        if (cb) cb();
        return;
    }
    const p = child;
    p.stopping = true;
    let done = false;
    const finish = function () {
        if (done) return;
        done = true;
        if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
        if (child === p) child = null;
        cleanupFrameFile();
        if (cb) cb();
    };
    p.once('exit', finish);
    writeEngine('quit');
    stopTimer = setTimeout(function () {
        try { p.kill('SIGTERM'); } catch (_) {}
        setTimeout(function () {
            try { p.kill('SIGKILL'); } catch (_) {}
            finish();
        }, 800);
    }, 1500);
}

function startEngine(cmd, client) {
    const seq = ++playSeq;
    stopEngine(function () {
        if (seq !== playSeq) return; /* a newer play came meanwhile: that one starts */
        if (child) return;           /* (another start already spawned) */
        const bad = checkSource(cmd && cmd.source);
        if (bad) {
            log('play refused: ' + bad + ' (' + String(cmd && cmd.source) + ')');
            send(client, { ev: 'error', error: bad });
            return;
        }
        const args = ['--input', cmd.source, '--frame-file', FRAME_FILE];
        if (cmd.audioInput) { args.push('--audio-input', String(cmd.audioInput)); }
        if (typeof cmd.start === 'number' && cmd.start > 0) { args.push('--start', String(cmd.start)); }
        if (typeof cmd.maxW === 'number' && cmd.maxW >= 16) { args.push('--max-w', String(cmd.maxW | 0)); }
        if (typeof cmd.maxH === 'number' && cmd.maxH >= 16) { args.push('--max-h', String(cmd.maxH | 0)); }
        if (cmd.nv12) { args.push('--nv12'); }
        if (typeof cmd.gainDb === 'number') { args.push('--gain', String(cmd.gainDb)); }
        if (cmd.even) { args.push('--even'); }
        if (typeof cmd.volume === 'number') { args.push('--volume', String(cmd.volume)); }
        if (typeof cmd.audioTrack === 'number' && cmd.audioTrack >= 0) { args.push('--audio-track', String(cmd.audioTrack | 0)); }

        const env = Object.assign({}, process.env);
        const p = cp.spawn(ENGINE_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'], env: env });
        child = p;
        let outBuf = '';

        p.stdout.on('data', function (chunk) {
            outBuf += chunk.toString('utf8');
            /* an engine being replaced or stopped may still print (a last tick): only the current one speaks */
            const current = child === p && !p.stopping;
            let nl;
            while ((nl = outBuf.indexOf('\n')) >= 0) {
                const line = outBuf.slice(0, nl).trim();
                outBuf = outBuf.slice(nl + 1);
                if (current && line.indexOf('MGU ') === 0) {
                    try {
                        const ev = JSON.parse(line.slice(4));
                        send(activeClient, ev);
                    } catch (_) {}
                }
            }
        });

        p.stderr.on('data', function (chunk) {
            const s = chunk.toString('utf8').trim();
            if (s) log('engine: ' + s);
        });

        p.on('exit', function (code, sig) {
            const wasCurrent = child === p;
            if (wasCurrent) child = null;
            /* the frame file belongs to whichever engine runs now: a replaced one must not delete its successor's */
            if (wasCurrent) cleanupFrameFile();
            /* stopped: we asked it to go (stop, a new play); otherwise it ended or died on its own */
            send(activeClient, { ev: 'exit', code: code, signal: sig, stopped: !!p.stopping });
        });
    });
}

function handleCommand(cmd, client) {
    if (!cmd || typeof cmd.op !== 'string') return;
    switch (cmd.op) {
    case 'scan_usb': {
        const res = usb.scanRoots({
            procMounts: process.env.IDRIVE78_PROC_MOUNTS,
            roots: process.env.IDRIVE78_USB_ROOTS ? process.env.IDRIVE78_USB_ROOTS.split(':') : undefined,
        });
        send(client, { ev: 'usb', mounts: res.mounts, items: res.items });
        break;
    }
    case 'play':
        startEngine(cmd, client);
        break;
    case 'pause':
        writeEngine('pause');
        break;
    case 'resume':
        writeEngine('resume');
        break;
    case 'seek':
        if (typeof cmd.sec === 'number') writeEngine('seek ' + cmd.sec.toFixed(2));
        break;
    case 'video':
        writeEngine(cmd.on ? 'video on' : 'video off');
        break;
    case 'gain':
        if (typeof cmd.db === 'number') writeEngine('gain ' + cmd.db);
        break;
    case 'even':
        writeEngine(cmd.on ? 'even on' : 'even off');
        break;
    case 'volume':
        if (typeof cmd.v === 'number') writeEngine('volume ' + cmd.v);
        break;
    case 'audio_delay':
        if (typeof cmd.ms === 'number') writeEngine('audio_delay ' + (cmd.ms | 0));
        break;
    case 'audio_track':
        if (typeof cmd.idx === 'number') writeEngine('audio_track ' + (cmd.idx | 0));
        break;
    case 'stop':
        playSeq++; /* a play still waiting for the old engine to exit must not start after this stop */
        stopEngine(function () { send(client, { ev: 'stopped' }); });
        break;
    default:
        send(client, { ev: 'error', error: 'unknown op: ' + cmd.op });
        break;
    }
}

function mkdirp(dir) {
    if (!dir || dir === '/') return;
    try { if (fs.statSync(dir).isDirectory()) return; } catch (_) {}
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

function main() {
    const dir = path.dirname(SOCK_PATH);
    mkdirp(dir);
    try { fs.unlinkSync(SOCK_PATH); } catch (_) {}

    const srv = net.createServer(function (sock) {
        if (activeClient && activeClient !== sock) {
            try { activeClient.destroy(); } catch (_) {}
        }
        activeClient = sock;
        let buf = '';
        sock.on('data', function (chunk) {
            buf += chunk.toString('utf8');
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                try { handleCommand(JSON.parse(line), sock); }
                catch (e) { send(sock, { ev: 'error', error: 'bad json' }); }
            }
        });
        sock.on('close', function () {
            if (activeClient === sock) {
                activeClient = null;
                stopEngine();
            }
        });
        sock.on('error', function () {});
    });

    srv.listen(SOCK_PATH, function () {
        try {
            const gid = resolveAppGid();
            if (gid !== null && process.getuid && process.getuid() === 0) {
                fs.chownSync(SOCK_PATH, 0, gid);
                fs.chmodSync(SOCK_PATH, 0o660);
            } else {
                fs.chmodSync(SOCK_PATH, 0o666);
            }
        } catch (e) {
            log('chmod/chown sock warn: ' + e.message);
        }
        log('listening on ' + SOCK_PATH);
    });

    function shutdown() {
        stopEngine(function () {
            try { srv.close(); } catch (_) {}
            try { fs.unlinkSync(SOCK_PATH); } catch (_) {}
            process.exit(0);
        });
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

if (require.main === module) main();

module.exports = { handleCommand: handleCommand, stopEngine: stopEngine };
