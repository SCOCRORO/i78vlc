'use strict';
/**
 * e2e_id8_id7_test.js - Node 8.16.2 test suite for usb_scanner, safety, car_audio, ui, and main.
 * Also generates mgu-render/1 replay streams (.bin) for ID8 (2880x764) & ID7 (1796x632)
 * including live OP_VIDEO (19) pointing at /dev/shm/mgu-video-idrive78.
 */
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const usb = require(path.join(ROOT, 'native/idrive78-player-d/usb_scanner.js'));
const { createCarAudio } = require(path.join(ROOT, 'apps/idrive78_player/src/car_audio.js'));
const { createSafetyGuard } = require(path.join(ROOT, 'apps/idrive78_player/src/safety.js'));
const { RenderClient } = require(path.join(ROOT, 'apps/idrive78_player/src/mgu_render_client.js'));
const kit = require(path.join(ROOT, 'apps/idrive78_player/src/record.js'));
const ui = require(path.join(ROOT, 'apps/idrive78_player/src/ui.js'));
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
    fs.writeFileSync(path.join(stick, 'Movies', 'Clip.wmv'), 'wmv');
    fs.writeFileSync(path.join(stick, 'Movies', 'Live.ts'), 'ts');
    fs.writeFileSync(path.join(stick, 'Movies', 'Episode_2.ro.srt'), '1\n00:00:01,000 --> 00:00:02,000\nSalut');
    fs.writeFileSync(path.join(stick, 'Movies', 'Episode_2.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHi');
    fs.writeFileSync(path.join(stick, '$RECYCLE.BIN', 'ignored.mp4'), 'trash');

    const mountsFile = path.join(tmpUsb, 'mounts');
    fs.writeFileSync(mountsFile, '/dev/sda1 ' + stick + ' exfat ro,relatime 0 0\n');

    const res = usb.scanRoots({ procMounts: mountsFile, prefixes: [path.join(tmpUsb, 'media')], fallbackRoots: [] });
    assert.strictEqual(res.mounts.length, 1);
    assert.strictEqual(res.mounts[0].fstype, 'exfat');
    assert.strictEqual(res.items.length, 4);
    assert.strictEqual(res.items[1].name, 'Episode_2.mkv');
    assert.strictEqual(res.items[2].name, 'Episode_10.mkv');
    assert.strictEqual(res.items[1].subs.length, 2);
    console.log('PASS  usb_scanner (exFAT /proc/mounts, mkv/wmv/ts, natural sort, .srt matching)');
})();

/* 2. Screen guard: video whatever the speed (no VIM, no speed read); hidden stops it, shown brings it back */
(function testSafetyGuard() {
    let lastAllowed = true;
    let exited = 0;
    const g = createSafetyGuard({
        onPolicyChange: function (allowed) { lastAllowed = allowed; },
        onExit: function () { exited++; },
    });
    assert.strictEqual(g.isVideoAllowed(), true);
    assert.strictEqual(typeof g.updateSpeed, 'undefined', 'no speed input any more');
    g.setVisible(false);
    assert.strictEqual(g.isVideoAllowed(), false);
    assert.strictEqual(lastAllowed, false);
    assert.strictEqual(exited, 1);
    g.setVisible(true);
    assert.strictEqual(g.isVideoAllowed(), true);
    g.stop();
    console.log('PASS  screen guard (video always while shown, stops when hidden)');
})();

/* 3. CarAudio SOME/IP Promise-based proxy routing tests */
(function testCarAudio() {
    const calls = [];
    /* struct-form typed proxy: method(args, timeoutMs); anything else is refused as the native binding does */
    const struct = function (fn) {
        return function (arg, timeout) {
            if (!arg || typeof arg !== 'object' || typeof timeout !== 'number') return Promise.reject(new Error('Invalid argument'));
            return fn(arg);
        };
    };
    const ca = createCarAudio({
        dataDir: OUT_DIR,
        commandControl: {
            getListMainConnections: struct(function () { calls.push('list'); return Promise.resolve({ listConnections: [] }); }),
            connect: struct(function (arg) { calls.push('connect:' + arg.sourceID + '>' + arg.sinkID); return Promise.resolve({ mainConnectionID: 42, amError: 'E_OK' }); }),
            disconnect: struct(function (arg) { calls.push('disconnect:' + arg.mainConnectionID); return Promise.resolve({ amError: 'E_OK' }); }),
        },
        routingObserver: {
            hookSourceAvailablityStatusChange: struct(function (arg) { calls.push('avail:' + arg.availability.availability); return Promise.resolve(); }),
        },
    });
    ca.acquire(function (err, id) {
        assert.ifError(err);
        assert.strictEqual(id, 42);
        assert.strictEqual(ca.isConnected(), true);
        ca.release(function () {
            assert.strictEqual(ca.isConnected(), false);
            assert.deepStrictEqual(calls, ['list', 'avail:A_AVAILABLE', 'connect:287>1024', 'disconnect:42', 'avail:A_UNAVAILABLE']);
            console.log('PASS  car_audio (Promise-based SOME/IP AudioManager 287->1024 acquire & release)');
        });
    });
})();

/* 3b. OAP Linker module/require compatibility check */
(function testOapManifestModules() {
    const mguApp = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/idrive78_player/mgu-app.json'), 'utf8'));
    const basenames = mguApp.modules.map(function (m) { return './' + path.basename(m); });
    const builtins = Object.keys(process.binding('natives'));
    const sdk = mguApp.sdk || [];
    mguApp.modules.forEach(function (rel) {
        const src = fs.readFileSync(path.join(ROOT, 'apps/idrive78_player', rel), 'utf8');
        const re = /require\('([^']+)'\)/g;
        let m;
        while ((m = re.exec(src)) !== null) {
            const req = m[1];
            const ok = basenames.indexOf(req) >= 0 || builtins.indexOf(req) >= 0 || sdk.indexOf(req) >= 0;
            assert.ok(ok, rel + ' requires "' + req + '" which is not in modules/builtins/sdk');
        }
    });
    console.log('PASS  oap_link module & require() check (' + mguApp.modules.length + ' modules verified)');
})();

/* 3c. Bundle entry gate: the OAP linker wraps every app module in the donor's
 * browserify prelude, whose local require has no `.main`. v0.1.2 booted only on
 * `require.main === module`, so the app shipped as a silent no-op (no render
 * connection, blank page). This runs main.js inside that exact wrapper. */
(function testBundleEntryGate() {
    const PRELUDE = '(function e(t,n,r){function s(o,u){if(!n[o]){if(!t[o]){var a=typeof require=="function"&&require;' +
        'if(!u&&a)return a(o,!0);throw new Error("Cannot find module \'"+o+"\'")}var f=n[o]={exports:{}};' +
        't[o][0].call(f.exports,function(e){var n=t[o][1][e];return s(n?n:e)},f,f.exports,e,t,n,r)}return n[o].exports}' +
        'for(var i=0;i<r.length;i++)s(r[i]);return s})';
    const entry = fs.readFileSync(path.join(ROOT, 'apps/idrive78_player/src/main.js'), 'utf8');
    const stubs = {
        1: 'exports.RenderClient = function () {};',
        2: 'module.exports = {};',
        3: 'exports.createCarAudio = function () {};',
        4: 'exports.createSafetyGuard = function () {};',
        5: 'module.exports = {};',
        6: 'module.exports = {};',
        7: 'exports.getSDKLogger = function () { return { info: function () {}, warn: function () {} }; };',
        8: 'module.exports = function () {};',
        9: 'exports.createHost = function () { global.__idrive78_booted = true; };',
    };
    const deps = {
        './mgu_render_client.js': 1, './record.js': 2, './car_audio.js': 3, './safety.js': 4, './ui.js': 5,
        'oap-sdk/src/someip/someipBuilders': 6, 'oap-sdk/src/logging/logging': 7,
        'oap-sdk/src/core/OnlineApp.js': 8, './online-host.js': 9,
    };
    const mods = Object.keys(stubs).map((id) =>
        id + ':[function(require,module,exports){\n' + stubs[id] + '\n},{}]');
    mods.push('10000:[function(require,module,exports){\n' + entry + '\n},' + JSON.stringify(deps) + ']');
    const bundle = 'global.__idrive78_booted = false;\n' + PRELUDE + '({' + mods.join(',') + '},{},[10000]);\n' +
        'if (!global.__idrive78_booted) { console.error("the app did not boot inside the OAP bundle"); process.exit(3); }\n';
    const out = path.join(OUT_DIR, 'bundle_entry_gate.js');
    fs.writeFileSync(out, bundle);
    cp.execFileSync(process.execPath, [out], { stdio: 'pipe' });
    console.log("PASS  bundle entry gate (main.js boots under the linker's prelude require)");
})();

/* 3d. ID7 exposes both renderer modes, but this app's RHMI page is not the
 * LT_State_A4A_WelcomeApp template required for embed. Always use its layer. */
(function testId7UsesLayerForStandardRhmiPage() {
    const EventEmitter = require('events');
    function FakeGpu() {
        EventEmitter.call(this);
        this.ready = true;
        this.opts = { file: true };
        this.calls = [];
    }
    FakeGpu.prototype = Object.create(EventEmitter.prototype);
    FakeGpu.prototype.constructor = FakeGpu;
    FakeGpu.prototype.mode = function (mode) { this.calls.push(['mode', mode]); };
    FakeGpu.prototype.place = function (box) { this.calls.push(['place', box]); };
    FakeGpu.prototype.claim = function (areas) { this.calls.push(['claim', areas]); };
    FakeGpu.prototype.grab = function (on) { this.calls.push(['grab', on]); };
    FakeGpu.prototype.show = function (on) { this.calls.push(['show', on]); };
    FakeGpu.prototype.frame = function () { this.calls.push(['frame']); return true; };

    const gpu = new FakeGpu();
    const logs = [];
    const app = startApp({
        gpu: gpu,
        dataDir: OUT_DIR,
        skipConnect: true,
        log: {
            info: function (line) { logs.push(String(line)); },
            warn: function (line) { logs.push(String(line)); },
        },
    });
    gpu.emit('ready', { w: 1920, h: 720 }, {
        modes: ['layer', 'embed'],
        appArea: { x: 108, y: 82, w: 1790, h: 638 },
        embedBox: { x: 104, y: 88, w: 1796, h: 632 },
        videoNv12: true,
    });
    assert.ok(gpu.calls.some(function (c) { return c[0] === 'mode' && c[1] === 'layer'; }),
        'ID7 must choose layer, not the offered embed mode');
    assert.ok(!gpu.calls.some(function (c) { return c[0] === 'mode' && c[1] === 'embed'; }),
        'the standard RHMI page cannot host an embed surface');
    const place = gpu.calls.filter(function (c) { return c[0] === 'place'; })[0];
    assert.deepStrictEqual(place[1], {
        x: 108, y: 82, w: 1790, h: 638, scale: 1, ox: 0, oy: 0,
    });
    assert.ok(gpu.calls.some(function (c) { return c[0] === 'frame'; }),
        'the first UI frame should be sent after renderer readiness');
    gpu.emit('state', { mode: 'layer', onScreen: false, front: false });
    gpu.emit('closed');
    assert.ok(logs.some(function (line) { return line.indexOf('state mode=layer onScreen=false front=false') >= 0; }),
        'renderer visibility state must be logged for diagnosis');
    assert.ok(logs.some(function (line) { return line.indexOf('renderer CLOSED app surface') >= 0; }),
        'renderer surface closure must be logged for diagnosis');
    app.runAction({ type: 'toggle_debug' });
    assert.strictEqual(app.state.debugVisible, true, 'diagnostic panel can be opened from the UI');
    assert.ok(app.state.debugLogs.length >= 2, 'renderer events are retained for the on-screen log');
    console.log('PASS  ID7 renderer mode (standard RHMI page selects layer and appArea)');
})();

/* 3e. The LOG toggle must stay tappable on both HMIs: not painted over by
 * Rescaneaza in the browser header, and not covered by the panel it opens. */
(function testDiagnosticOverlayLayout() {
    const sizes = [{ w: 2880, h: 764, hmi: 'ID8' }, { w: 1796, h: 632, hmi: 'ID7' }];
    sizes.forEach(function (s) {
        const sc = s.w >= 2400 ? 1 : s.w / 1920;
        const browser = ui.renderFrame({
            screen: 'browser', hmi: s.hmi, files: [], mountsCount: 2, page: 0, even: true, gainDb: 9,
        }, s.w, s.h);
        const dbg = browser.items.filter(function (i) { return i.id === 'debug'; })[0];
        const refresh = browser.items.filter(function (i) { return i.id === 'refresh'; })[0];
        assert.ok(dbg && refresh, s.hmi + ': browser header must expose LOG and Rescaneaza');
        assert.ok(dbg.x + dbg.w <= refresh.x, s.hmi + ': LOG must not overlap Rescaneaza');

        const panel = ui.debugPanelLayout('browser', s.w, s.h, sc);
        assert.ok(panel.y >= dbg.y + dbg.h, s.hmi + ': log panel must start below the browser header');
        assert.ok(panel.x >= 0 && panel.y >= 0 && panel.x + panel.w <= s.w && panel.y + panel.h <= s.h,
            s.hmi + ': log panel must stay on screen');

        const player = ui.renderFrame({
            screen: 'player', hmi: s.hmi, playing: true, videoAllowed: true, osdVisible: true,
            vw: 1280, vh: 720, dur: 100, pos: 10, debugVisible: true,
        }, s.w, s.h);
        const plog = player.items.filter(function (i) { return i.id === 'debug'; })[0];
        assert.ok(plog, s.hmi + ': player top bar must expose LOG');
        const ppanel = ui.debugPanelLayout('player', s.w, s.h, sc);
        assert.ok(ppanel.y >= plog.y + plog.h, s.hmi + ': log panel must start below the LOG button');
        assert.ok(ppanel.x + ppanel.w <= s.w && ppanel.y + ppanel.h <= s.h,
            s.hmi + ': player log panel must stay on screen');
    });
    console.log('PASS  diagnostic LOG layout (clear of Rescaneaza and of its own panel on ID7/ID8)');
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
            /* The app registers the video only once the engine's frame file is
             * there; on a unit the engine creates it right after play. Stand in
             * for it so the replay carries the VIDEO message the renderer needs. */
            let stub = false;
            if (app.state.screen === 'player' && app.state.playing && app.state.videoAllowed !== false) {
                try { fs.writeFileSync('/dev/shm/mgu-video-idrive78', 'MGVF'); stub = true; } catch (_) {}
            }
            app.redraw();
            gpu.close();
            app.shutdown();
            if (stub) { try { fs.unlinkSync('/dev/shm/mgu-video-idrive78'); } catch (_) {} }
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

function fullscreenScene(title, pos, dur) {
    return function (app) {
        app.state.screen = 'player';
        app.state.playing = true;
        app.state.videoAllowed = true;
        app.state.osdVisible = true;
        app.state.fullscreen = true;
        app.state.title = title;
        app.state.vw = 640;
        app.state.vh = 360;
        app.state.hw = true;
        app.state.nv12 = true;
        app.state.pos = pos;
        app.state.dur = dur;
        app.state.focusIdx = 8;
    };
}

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
        return renderReplay(path.join(OUT_DIR, 'id8-fullscreen.bin'), 2880, 960, fullscreenScene('BMW_G80_M3_Touring_4K.mkv', 124, 360));
    })
    .then(function () {
        return renderReplay(path.join(OUT_DIR, 'id7-fullscreen.bin'), 1920, 720, fullscreenScene('Dashcam_TrackDay_Spa.mp4', 85, 420));
    })
    .then(function () {
        console.log('PASS  generated ID8 (2880x764) & ID7 (1796x632) mgu-render replay sessions');
    })
    .catch(function (err) {
        console.error(err);
        process.exit(1);
    });
