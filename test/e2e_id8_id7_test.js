'use strict';
/**
 * e2e_id8_id7_test.js - Node 8.16.2 test suite for usb_scanner, safety, car_audio, ui, and main.
 * Also generates mgu-render/1 replay streams (.bin) for ID8 (2880x764) & ID7 (1796x632)
 * including live OP_VIDEO (19) pointing at /dev/shm/mgu-video-idrive78.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const usb = require(path.join(ROOT, 'native/idrive78-player-d/usb_scanner.js'));
const { createCarAudio } = require(path.join(ROOT, 'apps/idrive78_player/src/car_audio.js'));
const { createSafetyGuard } = require(path.join(ROOT, 'apps/idrive78_player/src/safety.js'));
const { RenderClient } = require(path.join(ROOT, 'apps/idrive78_player/lib/mgu_render_client.js'));
const kit = require(path.join(ROOT, 'apps/idrive78_player/lib/record.js'));
const { startApp } = require(path.join(ROOT, 'apps/idrive78_player/src/main.js'));

function mkdirp(dir) {
    if (!dir || dir === '/') return;
    try { if (fs.statSync(dir).isDirectory()) return; } catch (_) {}
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

const OUT_DIR = process.argv[2] || path.join(ROOT, 'test/out');
mkdirp(OUT_DIR);

/* 1. USB Scanner tests */
(function testUsbScanner() {
    const tmpUsb = path.join(OUT_DIR, 'mock_usb');
    const stick = path.join(tmpUsb, 'media', 'MY_STICK');
    mkdirp(path.join(stick, 'Movies'));
    mkdirp(path.join(stick, '$RECYCLE.BIN'));
    fs.writeFileSync(path.join(stick, 'Movies', 'Episode_10.mkv'), 'mkv10');
    fs.writeFileSync(path.join(stick, 'Movies', 'Episode_2.mkv'), 'mkv2');
    fs.writeFileSync(path.join(stick, 'Movies', 'Episode_2.ro.srt'), '1\n00:00:01,000 --> 00:00:02,000\nSalut');
    fs.writeFileSync(path.join(stick, 'Movies', 'Episode_2.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHi');
    fs.writeFileSync(path.join(stick, '$RECYCLE.BIN', 'ignored.mp4'), 'trash');

    const mountsFile = path.join(tmpUsb, 'mounts');
    fs.writeFileSync(mountsFile, '/dev/sda1 ' + stick + ' exfat ro,relatime 0 0\n');

    const res = usb.scanRoots({ procMounts: mountsFile, prefixes: [path.join(tmpUsb, 'media')], fallbackRoots: [] });
    assert.strictEqual(res.mounts.length, 1);
    assert.strictEqual(res.mounts[0].fstype, 'exfat');
    assert.strictEqual(res.items.length, 2);
    assert.strictEqual(res.items[0].name, 'Episode_2.mkv');
    assert.strictEqual(res.items[1].name, 'Episode_10.mkv');
    assert.strictEqual(res.items[0].subs.length, 2);
    console.log('PASS  usb_scanner (exFAT /proc/mounts, natural sort, .srt matching, skip $RECYCLE.BIN)');
})();

/* 2. Safety Guard tests */
(function testSafetyGuard() {
    let fakeNow = 10000;
    let lastAllowed = true;
    let exited = 0;
    const g = createSafetyGuard({
        now: function () { return fakeNow; },
        onPolicyChange: function (allowed) { lastAllowed = allowed; },
        onExit: function () { exited++; },
    });
    g.updateSpeed(0);
    assert.strictEqual(g.isVideoAllowed(), true);
    g.updateSpeed(3.0);
    assert.strictEqual(g.isVideoAllowed(), true);
    g.updateSpeed(15.0);
    assert.strictEqual(g.isVideoAllowed(), false);
    assert.strictEqual(lastAllowed, false);
    g.updateSpeed(0);
    assert.strictEqual(g.isVideoAllowed(), true);
    fakeNow += 6000; /* stale > 5000 ms */
    g.evaluate();
    assert.strictEqual(g.isVideoAllowed(), false);
    g.setVisible(false);
    assert.strictEqual(exited, 1);
    g.stop();
    console.log('PASS  safety (parked <=3 km/h, Podcast transition >3 km/h, stale >5s, hidden exit)');
})();

/* 3. CarAudio SOME/IP routing tests */
(function testCarAudio() {
    const calls = [];
    const ca = createCarAudio({
        dataDir: OUT_DIR,
        commandControl: {
            getListMainConnections: function (arg, cb) { calls.push('list'); cb(null, { listConnections: [] }); },
            connect: function (arg, cb) { calls.push('connect:' + arg.sourceID + '>' + arg.sinkID); cb(null, { mainConnectionID: 42, amError: 'E_OK' }); },
            disconnect: function (arg, cb) { calls.push('disconnect:' + arg.mainConnectionID); cb(null, { amError: 'E_OK' }); },
        },
        routingObserver: {
            hookSourceAvailablityStatusChange: function (arg, cb) { calls.push('avail:' + arg.availability.availability); cb(null); },
        },
    });
    ca.acquire(function (err, id) {
        assert.ifError(err);
        assert.strictEqual(id, 42);
        assert.strictEqual(ca.isConnected(), true);
        ca.release(function () {
            assert.strictEqual(ca.isConnected(), false);
            assert.deepStrictEqual(calls, ['list', 'avail:A_AVAILABLE', 'connect:287>1024', 'disconnect:42', 'avail:A_UNAVAILABLE']);
            console.log('PASS  car_audio (AudioManager 287->1024 acquire & release)');
        });
    });
})();

/* 4. Generate real mgu-render/1 replay sessions for ID8 (2880x764) & ID7 (1796x632) */
function renderReplay(file, w, h, setupFn) {
    return new Promise(function (resolve) {
        const gpu = new RenderClient('idrive78_player', { warn: function () {}, info: function () {} }, { file: file, kit: kit, mode: 'layer' });
        const app = startApp({
            gpu: gpu,
            dataDir: OUT_DIR,
            skipConnect: true,
        });
        gpu.on('ready', function () {
            app.setBox(w, h);
            gpu.place({ x: 0, y: 0, w: w, h: h, scale: 1, ox: 0, oy: 0 });
            setupFn(app, gpu);
            app.redraw();
            gpu.close();
            resolve();
        });
        gpu.connect();
    });
}

const sampleFiles = [
    { name: 'BMW_G80_M3_Touring_4K.mkv', rel: 'Movies/BMW_G80_M3_Touring_4K.mkv', mount: 'USB_4K', path: '/media/USB_4K/Movies/BMW_G80_M3_Touring_4K.mkv', size: 4294967296, ext: 'mkv', subs: [{ lang: 'ro' }], resumePos: 1245, resumeDur: 3600 },
    { name: 'Dashcam_TrackDay_Spa.mp4', rel: 'Track/Dashcam_TrackDay_Spa.mp4', mount: 'USB_4K', path: '/media/USB_4K/Track/Dashcam_TrackDay_Spa.mp4', size: 812000000, ext: 'mp4', subs: [] },
    { name: 'TopGear_S10E01_Romania.avi', rel: 'Series/TopGear_S10E01_Romania.avi', mount: 'USB_4K', path: '/media/USB_4K/Series/TopGear_S10E01_Romania.avi', size: 734003200, ext: 'avi', subs: [{ lang: 'ro' }, { lang: 'en' }] },
];

Promise.resolve()
    .then(function () {
        return renderReplay(path.join(OUT_DIR, 'id8-browser.bin'), 2880, 764, function (app) {
            app.state.screen = 'browser';
            app.state.mountsCount = 1;
            app.state.files = sampleFiles;
            app.state.focusIdx = 1;
        });
    })
    .then(function () {
        return renderReplay(path.join(OUT_DIR, 'id8-video-live.bin'), 2880, 764, function (app) {
            app.state.screen = 'player';
            app.state.playing = true;
            app.state.videoAllowed = true;
            app.state.osdVisible = true;
            app.state.title = 'BMW_G80_M3_Touring_4K.mkv';
            app.state.vw = 640;
            app.state.vh = 360;
            app.state.hw = true;
            app.state.nv12 = true;
            app.state.pos = 124;
            app.state.dur = 360;
            app.state.audioShort = 'ENG AC3';
            app.state.focusIdx = 3;
        });
    })
    .then(function () {
        return renderReplay(path.join(OUT_DIR, 'id8-podcast.bin'), 2880, 764, function (app) {
            app.state.screen = 'player';
            app.state.playing = true;
            app.state.videoAllowed = false;
            app.state.osdVisible = true;
            app.state.title = 'TopGear_S10E01_Romania.avi';
            app.state.pos = 412;
            app.state.dur = 3120;
            app.state.audioLabel = 'AAC 2ch';
            app.state.focusIdx = 3;
        });
    })
    .then(function () {
        return renderReplay(path.join(OUT_DIR, 'id7-video-live.bin'), 1796, 632, function (app) {
            app.state.screen = 'player';
            app.state.playing = true;
            app.state.videoAllowed = true;
            app.state.osdVisible = true;
            app.state.title = 'Dashcam_TrackDay_Spa.mp4';
            app.state.vw = 640;
            app.state.vh = 360;
            app.state.hw = true;
            app.state.nv12 = true;
            app.state.pos = 85;
            app.state.dur = 420;
            app.state.audioShort = 'AAC';
            app.state.focusIdx = 3;
        });
    })
    .then(function () {
        console.log('PASS  generated ID8 (2880x764) & ID7 (1796x632) mgu-render replay sessions');
    })
    .catch(function (err) {
        console.error(err);
        process.exit(1);
    });
