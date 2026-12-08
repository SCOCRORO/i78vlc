'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const path = require('path');
const os = require('os');
const fs = require('fs');

/* The renderer opens this file when it receives the video registration; the
 * engine creates it only after the play command, so the app must wait. */
const FRAME_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'i78-frame-')), 'mgu-video-test');
process.env.IDRIVE78_FRAME_FILE = FRAME_FILE;

const { startApp } = require('../apps/idrive78_player/src/main.js');

function FakeGpu() {
    EventEmitter.call(this);
    this.ready = true;
    this.opts = { file: true };
    this.frames = 0;
    this.videos = [];
    this.shows = [];
    this.visible = false;
}
FakeGpu.prototype.on = EventEmitter.prototype.on;
FakeGpu.prototype.removeListener = EventEmitter.prototype.removeListener;
FakeGpu.prototype.emit = EventEmitter.prototype.emit;
FakeGpu.prototype = Object.create(EventEmitter.prototype);
FakeGpu.prototype.constructor = FakeGpu;
FakeGpu.prototype.frame = function () { this.frames++; return true; };
FakeGpu.prototype.video = function (id, file) { this.videos.push([id, file]); };
FakeGpu.prototype.mode = function (m) { if (m === undefined) return 'layer'; return m; };
FakeGpu.prototype.place = function (pl) { this.placement = pl; };
FakeGpu.prototype.claim = function () {};
FakeGpu.prototype.grab = function () {};
FakeGpu.prototype.alive = function () { this.alives = (this.alives || 0) + 1; };
FakeGpu.prototype.show = function (on, force) {
    this.visible = !!on;
    this.shows.push([!!on, !!force]);
};
FakeGpu.prototype.close = function () {};

function FakeSocket() {
    this.destroyed = false;
    this.writable = true;
    this.commands = [];
}
FakeSocket.prototype.write = function (line) { this.commands.push(JSON.parse(line)); return true; };
FakeSocket.prototype.destroy = function () { this.destroyed = true; this.writable = false; };

function file() {
    return { name: 'test-video.mp4', path: '/media/USB/Filme/test-video.mp4', size: 1024, ext: 'mp4', subs: [] };
}
function delay(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function makeApp(audio, waitMs) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'i78-play-'));
    const gpu = new FakeGpu();
    const sock = new FakeSocket();
    const app = startApp({
        gpu: gpu,
        ctlSock: sock,
        carAudio: audio,
        dataDir: dir,
        skipConnect: true,
        audioRouteWaitMs: waitMs,
    });
    return { app: app, gpu: gpu, sock: sock };
}

async function testVideoStartsWhenAudioRouteStalls() {
    let acquireCallback = null;
    const audio = {
        acquire: function (cb) { acquireCallback = cb; return new Promise(function () {}); },
        release: function () {},
        isConnected: function () { return false; },
    };
    const env = makeApp(audio, 20);
    env.app.playFile(file());
    assert.strictEqual(env.app.state.screen, 'player', 'selecting a file changes screen immediately');
    assert.strictEqual(env.app.state.audioPending, true, 'the UI reports audio route setup');
    assert.ok(env.gpu.frames > 0, 'player screen redraws before AudioManager responds');
    assert.strictEqual(typeof acquireCallback, 'function');
    await delay(45);
    const plays = env.sock.commands.filter(function (c) { return c.op === 'play'; });
    assert.strictEqual(plays.length, 1, 'video play command is sent after the bounded wait');
    assert.strictEqual(plays[0].source, file().path);
    assert.strictEqual(env.app.state.audioPending, false);
    assert.ok(/fara sunet/.test(env.app.state.notice));
    env.app.shutdown();
}

async function testAudioSuccessStartsOnce() {
    const audio = {
        acquire: function (cb) { cb(null, 42); return Promise.resolve(42); },
        release: function () {},
        isConnected: function () { return true; },
    };
    const env = makeApp(audio, 20);
    env.app.playFile(file());
    await delay(35);
    const plays = env.sock.commands.filter(function (c) { return c.op === 'play'; });
    assert.strictEqual(plays.length, 1, 'callback and promise completion must not start the engine twice');
    assert.strictEqual(env.app.state.notice, '');
    env.app.shutdown();
}

async function testStopCancelsPendingPlay() {
    let acquireCallback = null;
    let connected = false;
    let releases = 0;
    const audio = {
        acquire: function (cb) { acquireCallback = cb; return new Promise(function () {}); },
        release: function () { releases++; connected = false; },
        isConnected: function () { return connected; },
    };
    const env = makeApp(audio, 40);
    env.app.playFile(file());
    env.app.stopPlayback();
    connected = true;
    acquireCallback(null, 7);
    await delay(10);
    assert.strictEqual(env.sock.commands.filter(function (c) { return c.op === 'play'; }).length, 0,
        'a late route callback cannot start a file after Stop');
    assert.ok(releases >= 2, 'a route that finishes after Stop is released');
    env.app.shutdown();
}

async function testVideoRegistrationWaitsForEngineFrame() {
    const audio = {
        acquire: function (cb) { cb(null, 3); return Promise.resolve(3); },
        release: function () {},
        isConnected: function () { return true; },
    };
    const env = makeApp(audio, 20);
    env.app.playFile(file());
    await delay(40);
    const early = env.gpu.videos.filter(function (v) { return v[1] === FRAME_FILE; });
    assert.strictEqual(early.length, 0,
        'the renderer must not be asked for a frame file the engine has not created yet');
    fs.writeFileSync(FRAME_FILE, 'MGVF');
    await delay(280);
    const regs = env.gpu.videos.filter(function (v) { return v[1] === FRAME_FILE; });
    assert.strictEqual(regs.length, 1,
        'video registration is retried once the engine writes its first frame');
    assert.strictEqual(regs[0][0], 1);
    env.app.stopPlayback();
    assert.ok(env.gpu.videos.some(function (v) { return v[0] === 1 && v[1] === null; }),
        'stopping playback drops the video registration');
    env.app.shutdown();
    try { fs.unlinkSync(FRAME_FILE); } catch (_) {}
}

async function testRendererCloseIsShownAgainOnEntry() {
    const audio = {
        acquire: function (cb) { cb(null, 5); return Promise.resolve(5); },
        release: function () {},
        isConnected: function () { return true; },
    };
    const env = makeApp(audio, 20);
    env.gpu.emit('ready', { w: 1796, h: 632 }, {
        modes: ['layer'], appArea: { x: 0, y: 76, w: 1796, h: 632 }, video: true, videoNv12: false,
    });
    await delay(5);
    env.app.setScreenVisible(true);
    assert.deepStrictEqual(env.gpu.shows[env.gpu.shows.length - 1], [true, true],
        'entering the app forces SHOW: the renderer keeps a layer off until it gets SHOW');
    /* mgu-render's touch_outside: the HMI was touched, the layer app is hidden and only SHOW brings it back */
    env.gpu.emit('closed');
    assert.strictEqual(env.app.state.playing, false);
    env.app.setScreenVisible(true);
    assert.deepStrictEqual(env.gpu.shows[env.gpu.shows.length - 1], [true, true],
        'the next entry re-shows the layer even when the client already thinks it is shown');
    assert.ok(env.gpu.frames > 0, 'the re-shown layer redraws its frame');
    env.app.shutdown();
}

/* mgu-render's X_CCU is the raw FrontCCU state (u16 knob counter, press/tilt bytes) repeated on every event; the app
 * used to read it as deltas and named fields (ev.back, tilt 'SOUTH'), so on the car no press, tilt or back worked. */
async function testControllerDrivesPlayer() {
    const audio = {
        acquire: function (cb) { cb(null, 42); return Promise.resolve(42); },
        release: function () {},
        isConnected: function () { return true; },
    };
    const env = makeApp(audio, 20);
    const ccu = function (knob, press, tilt) { env.gpu.emit('ccu', { seq: 0, knob: knob, press: press, tilt: tilt }); };
    env.app.playFile(file());
    await delay(30);
    assert.strictEqual(env.app.state.screen, 'player');
    ccu(40000, 0, 0); /* first state: a counter value, no movement */
    assert.strictEqual(env.app.state.screen, 'player', 'a raw knob counter is not a seek or a step');
    const seeks = env.sock.commands.filter(function (c) { return c.op === 'seek'; }).length;
    assert.strictEqual(seeks, 0, 'the knob counter must not be taken as a seek');

    /* the OSD hides; a knob step brings it back instead of seeking */
    env.app.state.osdVisible = false;
    ccu(40001, 0, 0);
    assert.strictEqual(env.app.state.osdVisible, true, 'turning the knob on a bare video shows the controls');
    assert.strictEqual(env.sock.commands.filter(function (c) { return c.op === 'seek'; }).length, 0);

    /* press on Vol - lowers the volume */
    const before = env.app.state.volume;
    env.app.redraw();
    env.app.state.osdVisible = true;
    /* walk focus to vol_down by knob steps: find it in the drawn items */
    let guard = 0;
    let k = 40001;
    const focusedId = function () {
        const ui = require('../apps/idrive78_player/src/ui.js');
        const r = ui.renderFrame(env.app.state, 1796, 632);
        return r.items[env.app.state.focusIdx] && r.items[env.app.state.focusIdx].id;
    };
    while (focusedId() !== 'vol_down' && guard++ < 30) { k++; ccu(k, 0, 0); }
    assert.strictEqual(focusedId(), 'vol_down', 'the knob walks the focus through the controls');
    ccu(k, 1, 0);
    assert.ok(env.app.state.volume < before, 'PRESS runs the focused control (Vol -)');
    ccu(k, 1, 0);
    const afterHeld = env.app.state.volume;
    ccu(k, 1, 0);
    assert.strictEqual(env.app.state.volume, afterHeld, 'a held press repeats in every event but acts once');
    ccu(k, 0, 0);

    /* controller pushed left: back to the list */
    ccu(k, 0, 10);
    assert.strictEqual(env.app.state.screen, 'browser', 'tilt WEST leaves the player');
    assert.ok(env.sock.commands.some(function (c) { return c.op === 'stop'; }), 'and stops the engine');
    env.app.shutdown();
}

/* The HMI's back arrow (a touch outside the layer) on the app's first page: mgu-render CLOSEs the layer, the HMI has
 * nowhere to go back to and keeps showing the app's RHMI page - only its title - with no visibility event. The
 * layer must come back by itself while the renderer says the app is still in front, and not when the HMI moved on. */
async function testClosedLayerComesBackWhileInFront() {
    const audio = { acquire: function (cb) { cb(null, 1); return Promise.resolve(1); }, release: function () {}, isConnected: function () { return true; } };
    const make = function (frontGate) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'i78-front-'));
        const gpu = new FakeGpu();
        const app = startApp({ gpu: gpu, ctlSock: new FakeSocket(), carAudio: audio, dataDir: dir, skipConnect: true, reshowMs: 15 });
        gpu.emit('ready', { w: 1920, h: 720 }, { modes: ['layer'], appArea: { x: 124, y: 88, w: 1796, h: 632 },
            video: true, controller: true, frontGate: frontGate });
        return { app: app, gpu: gpu };
    };
    const lastShow = function (gpu) { return gpu.shows[gpu.shows.length - 1]; };

    /* still in front: shown again */
    let env = make(true);
    env.gpu.emit('state', { mode: 'layer', onScreen: true, front: true });
    env.gpu.emit('closed');
    env.gpu.emit('state', { mode: 'layer', onScreen: false, front: true });
    const before = env.gpu.shows.length;
    await delay(40);
    assert.ok(env.gpu.shows.length > before && lastShow(env.gpu)[0] === true && lastShow(env.gpu)[1] === true,
        'a closed layer whose app is still in front is shown again (forced SHOW)');
    env.app.shutdown();

    /* the touch took the HMI elsewhere: stays off until the next entry */
    env = make(true);
    env.gpu.emit('closed');
    env.gpu.emit('state', { mode: 'layer', onScreen: false, front: false });
    let n = env.gpu.shows.length;
    await delay(40);
    assert.strictEqual(env.gpu.shows.length, n, 'no re-show over the HMI when the app is no longer in front');
    env.app.setScreenVisible(true);
    assert.deepStrictEqual(lastShow(env.gpu), [true, true], 'the next entry still brings it back');
    env.app.shutdown();

    /* no foreground gate: cannot tell, so never re-shows on its own */
    env = make(false);
    env.gpu.emit('closed');
    env.gpu.emit('state', { mode: 'layer', onScreen: false, front: true });
    n = env.gpu.shows.length;
    await delay(40);
    assert.strictEqual(env.gpu.shows.length, n, 'without a foreground gate a closed layer waits for the next entry');
    env.app.shutdown();

    /* hidden by the host meanwhile: the pending re-show is cancelled */
    env = make(true);
    env.gpu.emit('state', { mode: 'layer', onScreen: true, front: true });
    env.gpu.emit('closed');
    env.app.setScreenVisible(false);
    n = env.gpu.shows.length;
    await delay(40);
    assert.strictEqual(env.gpu.shows.length, n, 'leaving the app cancels the re-show');
    env.app.shutdown();
}

/* The code pass: engine crash and daemon loss leave the player, pages stop at the last one, a closed LOG panel and
 * an unchanged second cost no frame, and the text is drawn with the family asked for. */
/* Full screen: while a film plays the layer covers the whole display (the HMI's status bar too), back in the list
 * it is the app area again; the choice is kept for the next start. */
async function testFullscreen() {
    const audio = { acquire: function (cb) { cb(null, 1); return Promise.resolve(1); }, release: function () {}, isConnected: function () { return true; } };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'i78-full-'));
    const start = function () {
        const gpu = new FakeGpu();
        const app = startApp({ gpu: gpu, ctlSock: new FakeSocket(), carAudio: audio, dataDir: dir, skipConnect: true, audioRouteWaitMs: 5 });
        gpu.emit('ready', { w: 1920, h: 720 }, { modes: ['layer'], appArea: { x: 124, y: 88, w: 1796, h: 632 }, video: true });
        return { app: app, gpu: gpu };
    };
    let env = start();
    assert.deepStrictEqual([env.gpu.placement.x, env.gpu.placement.w, env.gpu.placement.h], [124, 1796, 632]);
    env.app.playFile(file());
    await delay(20);
    const btn = function () { return env.app.state; };
    env.app.runAction({ type: 'toggle_fullscreen' });
    assert.strictEqual(btn().fullscreen, true);
    assert.deepStrictEqual([env.gpu.placement.x, env.gpu.placement.y, env.gpu.placement.w, env.gpu.placement.h], [0, 0, 1920, 720],
        'full screen: the layer covers the whole display');
    env.app.runAction({ type: 'back' });
    assert.deepStrictEqual([env.gpu.placement.x, env.gpu.placement.w, env.gpu.placement.h], [124, 1796, 632],
        'the list stays in the app area');
    env.app.shutdown();

    /* kept: the next start plays full screen straight away */
    env = start();
    env.app.playFile(file());
    await delay(20);
    assert.strictEqual(env.gpu.placement.w, 1920, 'full screen remembered');
    env.app.runAction({ type: 'toggle_fullscreen' });
    assert.strictEqual(env.gpu.placement.w, 1796, 'off again: back to the app area while playing');
    env.app.shutdown();
}

async function testCodePassFixes() {
    const audio = { acquire: function (cb) { cb(null, 1); return Promise.resolve(1); }, release: function () {}, isConnected: function () { return true; } };
    const env = makeApp(audio, 5);
    const ev = env.app.handleDaemonEvent;

    /* engine killed by a signal while playing: back to the list with the reason */
    env.app.playFile(file());
    await delay(20);
    ev({ ev: 'exit', code: null, signal: 'SIGSEGV' });
    assert.strictEqual(env.app.state.playing, false, 'a crashed engine (signal) stops playback');
    assert.ok(/SIGSEGV/.test(env.app.state.notice), env.app.state.notice);

    /* an engine the daemon stopped itself (a new play) is not a crash */
    env.app.playFile(file());
    await delay(20);
    ev({ ev: 'exit', code: null, signal: 'SIGTERM', stopped: true });
    ev({ ev: 'exit', code: 0, signal: null, stopped: true });
    assert.strictEqual(env.app.state.playing, true, 'a replaced engine exiting does not stop the new playback');

    /* a track without a codec name no longer throws half-way through open */
    ev({ ev: 'open', w: 640, h: 360, dur: 100, audio_idx: 1, audio_tracks: [{ id: 1 }] });
    assert.strictEqual(env.app.state.vw, 640);
    assert.ok(/\?ch|ch/.test(env.app.state.audioLabel), 'label built without a codec: ' + env.app.state.audioLabel);

    /* ticks: a frame only when the shown second changes */
    env.app.state.osdVisible = true;
    ev({ ev: 'tick', pos: 10.0, dur: 100 });
    let n = env.gpu.frames;
    ev({ ev: 'tick', pos: 10.5, dur: 100 });
    assert.strictEqual(env.gpu.frames, n, 'the same second shown: no frame');
    ev({ ev: 'tick', pos: 11.0, dur: 100 });
    assert.strictEqual(env.gpu.frames, n + 1, 'a new second: one frame');

    /* diag with the LOG panel closed draws nothing */
    n = env.gpu.frames;
    env.app.diag('x');
    await delay(5);
    assert.strictEqual(env.gpu.frames, n, 'a log line with the panel closed costs no frame');
    env.app.state.debugVisible = true;
    env.app.diag('y'); env.app.diag('z');
    await delay(5);
    assert.strictEqual(env.gpu.frames, n + 1, 'lines with the panel open: one coalesced frame');
    env.app.state.debugVisible = false;
    env.app.stopPlayback();

    /* pages: Pagina > past the last page stays on it */
    const files = [];
    for (let i = 0; i < 9; i++) files.push({ name: 'f' + i + '.mp4', path: '/media/USB/f' + i + '.mp4', size: i, ext: 'mp4', subs: [] });
    ev({ ev: 'usb', mounts: [{}], items: files });
    for (let i = 0; i < 20; i++) env.app.runAction({ type: 'page', delta: 1 });
    const last = env.app.state.page;
    assert.ok(last >= 1 && last <= 8, 'the page stops at the last one: ' + last);
    env.app.runAction({ type: 'page', delta: -1 });
    assert.strictEqual(env.app.state.page, last - 1, 'one Pagina < goes back one page from the last');
    ev({ ev: 'usb', mounts: [{}], items: files.slice(0, 1) });
    assert.strictEqual(env.app.state.page, 0, 'a shorter list after a rescan brings the page back in range');
    env.app.shutdown();

    /* fonts: the family reaches the recorder (it used to get a string where opts go, so all text was 'label') */
    const ui = require('../apps/idrive78_player/src/ui.js');
    const rec = require('../apps/idrive78_player/src/record.js');
    const seen = [];
    const orig = rec.Recorder.prototype.text;
    rec.Recorder.prototype.text = function (str, x, y, size, c, opts) { seen.push(opts && opts.font); return orig.apply(this, arguments); };
    try {
        ui.renderFrame({ screen: 'browser', files: [], hmi: 'ID7' }, 1796, 632);
    } finally {
        rec.Recorder.prototype.text = orig;
    }
    assert.ok(seen.indexOf('bold') >= 0 && seen.indexOf('num') >= 0, 'bold and num families are used: ' + seen.join(','));
    assert.strictEqual(ui.asciiText('Ștefan și Țara — ăî'), 'Stefan si Tara - ai');
}

(async function () {
    await testVideoStartsWhenAudioRouteStalls();
    console.log('PASS  playback starts on timeout and UI leaves file browser immediately');
    await testAudioSuccessStartsOnce();
    console.log('PASS  playback starts once when AudioManager succeeds');
    await testVideoRegistrationWaitsForEngineFrame();
    console.log('PASS  video registration waits for the engine frame file (mgu-render opens eagerly)');
    await testRendererCloseIsShownAgainOnEntry();
    console.log('PASS  a layer closed by the HMI shows again on the next entry');
    await testStopCancelsPendingPlay();
    console.log('PASS  Stop cancels pending start and releases late audio route');
    await testControllerDrivesPlayer();
    console.log('PASS  controller (raw X_CCU): knob steps focus, press acts once, tilt WEST goes back');
    await testClosedLayerComesBackWhileInFront();
    console.log('PASS  a layer closed by the HMI back arrow comes back while the app is still in front');
    await testCodePassFixes();
    await testFullscreen();
    console.log('PASS  full screen: whole display while playing, app area for the list, remembered');
    console.log('PASS  code pass: crash/daemon loss, page bound, frames only when needed, fonts');
})().catch(function (err) {
    console.error(err && err.stack || err);
    process.exitCode = 1;
});
