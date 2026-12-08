'use strict';
/* idrive78-player-d with a stand-in engine: one engine at a time however fast plays come, only the current engine's
 * events reach the app, and only regular files under the USB roots (no symlink) are played. Node 8. */
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const DAEMON = path.join(__dirname, '..', 'native', 'idrive78-player-d', 'daemon.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'i78-daemon-'));
const media = path.join(dir, 'media', 'USB');
const alive = path.join(dir, 'alive');
fs.mkdirSync(path.join(dir, 'media'));
fs.mkdirSync(media);
fs.mkdirSync(alive);
fs.writeFileSync(path.join(media, 'a.mp4'), 'x');
fs.writeFileSync(path.join(media, 'b.mp4'), 'x');
fs.writeFileSync(path.join(dir, 'outside.mp4'), 'x');
fs.symlinkSync(path.join(dir, 'outside.mp4'), path.join(media, 'link.mp4'));

/* The engine: says open with its input, ticks, and on quit takes 300 ms to go (the real one closes ALSA, joins
 * threads); while alive it keeps a file named by its pid, so the test can count engines running at once. */
const fake = path.join(dir, 'fake-engine');
fs.writeFileSync(fake, '#!/usr/bin/env node\n' + `
const fs = require('fs');
const input = process.argv[process.argv.indexOf('--input') + 1];
const mark = ${JSON.stringify(alive)} + '/' + process.pid;
fs.writeFileSync(mark, input);
const say = (o) => process.stdout.write('MGU ' + JSON.stringify(o) + '\\n');
say({ ev: 'open', input: input });
const t = setInterval(() => say({ ev: 'tick', input: input }), 40);
process.stdin.on('data', (d) => {
    if (String(d).indexOf('quit') < 0) return;
    setTimeout(() => { say({ ev: 'tick', input: input, late: true }); clearInterval(t); say({ ev: 'stop' });
        try { fs.unlinkSync(mark); } catch (e) {} process.exit(0); }, 300);
});
`);
fs.chmodSync(fake, 0o755);

const sock = path.join(dir, 'ctl.sock');
const daemon = cp.spawn(process.execPath, [DAEMON], {
    env: Object.assign({}, process.env, {
        IDRIVE78_CTL_SOCK: sock, IDRIVE78_ENGINE_BIN: fake, IDRIVE78_FRAME_FILE: path.join(dir, 'frame'),
        IDRIVE78_USB_ROOTS: path.join(dir, 'media'),
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
});
daemon.stderr.on('data', () => {});

function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }
function engines() { return fs.readdirSync(alive).map((f) => fs.readFileSync(path.join(alive, f), 'utf8')); }

function connect() {
    return new Promise((resolve, reject) => {
        let tries = 0;
        const go = () => {
            const c = net.createConnection(sock);
            c.once('connect', () => resolve(c));
            c.once('error', () => { if (++tries > 50) reject(new Error('daemon did not listen')); else setTimeout(go, 50); });
        };
        go();
    });
}

(async function () {
    const c = await connect();
    const events = [];
    let buf = '';
    c.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) { events.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
    });
    const send = (o) => c.write(JSON.stringify(o) + '\n');
    const A = path.join(media, 'a.mp4'), B = path.join(media, 'b.mp4');

    send({ op: 'play', source: A });
    await delay(200);
    assert.deepStrictEqual(engines(), [A], 'one engine for the first play');

    /* Play B twice in a row while A is still exiting (quit takes 300 ms): one engine, B */
    send({ op: 'play', source: B });
    send({ op: 'play', source: B });
    await delay(1200);
    assert.deepStrictEqual(engines(), [B], 'two plays during the old engine\'s exit start one engine: ' + engines().join(','));

    /* nothing from A after B's play was asked for: A's late tick is not forwarded */
    const lateA = events.filter((e) => e.input === A && e.late);
    assert.strictEqual(lateA.length, 0, 'a replaced engine\'s output does not reach the app');
    const exitA = events.filter((e) => e.ev === 'exit');
    assert.ok(exitA.length >= 1 && exitA.every((e) => e.stopped === true), 'engines the daemon replaced exit with stopped: true');

    /* stop, then a play that would only start after the old engine exits... and a stop right after it */
    send({ op: 'stop' });
    await delay(600);
    assert.deepStrictEqual(engines(), [], 'stop leaves no engine');
    send({ op: 'play', source: A });
    await delay(150);
    send({ op: 'stop' });
    await delay(800);
    assert.deepStrictEqual(engines(), [], 'a stop after a play leaves no engine');

    /* sources: outside the roots, through a symlink, relative, not a file */
    const refused = async (src) => {
        const n = events.length;
        send({ op: 'play', source: src });
        await delay(150);
        const err = events.slice(n).filter((e) => e.ev === 'error')[0];
        assert.ok(err, 'refused: ' + src);
        assert.deepStrictEqual(engines(), [], 'no engine for ' + src);
        return err.error;
    };
    assert.ok(/outside/.test(await refused(path.join(dir, 'outside.mp4'))));
    assert.ok(/symlink/.test(await refused(path.join(media, 'link.mp4'))));
    assert.ok(/absolute/.test(await refused('media/USB/a.mp4')));
    assert.ok(/absolute/.test(await refused(media + '/../USB/a.mp4')));
    assert.ok(/regular file/.test(await refused(media)));
    assert.ok(/http|outside|absolute/.test(await refused('http://example.com/x.mp4')));

    c.destroy();
    daemon.kill('SIGTERM');
    console.log('PASS  daemon: one engine per play, replaced engines silent, only USB files without symlinks');
})().catch((e) => {
    console.error(e && e.stack || e);
    daemon.kill('SIGKILL');
    process.exitCode = 1;
});
