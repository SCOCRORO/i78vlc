'use strict';
/**
 * main.js - OAP OnlineApp entrypoint for iDrive 8 & iDrive 7 (MGU21) Video Player.
 * Node 8.16.2 compatible. Supports real OAP runtime (online-host.js + someipBuilders)
 * and headless/emulator testing via startApp(deps).
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { RenderClient } = require('./mgu_render_client.js');
const kit = require('./record.js');
const { createCarAudio } = require('./car_audio.js');
const { createSafetyGuard } = require('./safety.js');
const ui = require('./ui.js');

const CTL_SOCK = process.env.IDRIVE78_CTL_SOCK || '/run/idrive78-player/ctl.sock';
const VIDEO_ID = 1;
const FRAME_FILE = process.env.IDRIVE78_FRAME_FILE || '/dev/shm/mgu-video-idrive78';
const KEEPALIVE_MS = 800;
const OSD_HIDE_MS = 4000;
const AUDIO_ROUTE_WAIT_MS = 2000;

function defaultDataDir() {
    if (typeof process.getuid === 'function') {
        const p = '/var/opt/public/oap/oap_' + process.getuid() + '/data';
        try { if (fs.statSync(p).isDirectory()) return p; } catch (_) {}
    }
    return '/tmp';
}

function startApp(deps) {
    deps = deps || {};
    const log = deps.log || console;
    const dataDir = deps.dataDir || defaultDataDir();
    const posFile = path.join(dataDir, 'positions.json');
    const cfgFile = path.join(dataDir, 'settings.json');

    let positions = {};
    try { positions = JSON.parse(fs.readFileSync(posFile, 'utf8')); } catch (_) {}

    let savedCfg = { vim: true, even: true, gainDb: 9, aspect: 'fit' };
    try {
        const j = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        if (j && typeof j === 'object') {
            if (typeof j.vim === 'boolean') savedCfg.vim = j.vim;
            if (typeof j.even === 'boolean') savedCfg.even = j.even;
            if (typeof j.gainDb === 'number') savedCfg.gainDb = j.gainDb;
            if (typeof j.aspect === 'string') savedCfg.aspect = j.aspect;
        }
    } catch (_) {}

    function saveSettings() {
        try {
            fs.writeFileSync(cfgFile, JSON.stringify({
                vim: state.vim,
                even: state.even,
                gainDb: state.gainDb,
                aspect: state.aspect,
            }));
        } catch (_) {}
    }

    function savePosition(file, pos, dur) {
        if (!file || !(pos > 5)) return;
        const key = file.name + ':' + file.size;
        positions[key] = { pos: Math.floor(pos), dur: Math.floor(dur || 0), at: Date.now() };
        const keys = Object.keys(positions);
        if (keys.length > 100) {
            keys.sort(function (a, b) { return (positions[a].at || 0) - (positions[b].at || 0); });
            delete positions[keys[0]];
        }
        try { fs.writeFileSync(posFile, JSON.stringify(positions)); } catch (_) {}
    }

    const state = {
        screen: 'browser',
        hmi: fs.existsSync('/usr/lib/oap-mainapp21') ? 'ID8' : 'ID7',
        mountsCount: 0,
        files: [],
        page: 0,
        focusIdx: 0,
        playing: false,
        paused: false,
        vim: savedCfg.vim,
        videoAllowed: true,
        osdVisible: true,
        title: '',
        vw: 1280,
        vh: 720,
        hw: false,
        nv12: false,
        pos: 0,
        dur: 0,
        aspect: savedCfg.aspect,
        gainDb: savedCfg.gainDb,
        even: savedCfg.even,
        audioTracks: [],
        audioIdx: -1,
        audioLabel: '',
        audioShort: 'Audio',
        audioError: '',
        audioPending: false,
        notice: '',
        debugVisible: false,
        debugLogs: [],
        videoId: VIDEO_ID,
    };

    function diag(message, level) {
        const line = new Date().toISOString().slice(11, 19) + ' ' + String(message);
        state.debugLogs.push(line);
        if (state.debugLogs.length > 12) state.debugLogs.shift();
        const fn = level === 'warn' ? log.warn : log.info;
        if (fn) fn.call(log, String(message));
        if (gpu && gpu.ready) redraw();
    }

    let currentFile = null;
    let lastItems = [];
    let boxW = state.hmi === 'ID8' ? 2880 : 1796;
    let boxH = state.hmi === 'ID8' ? 764 : 632;
    let osdTimer = null;
    let keepaliveTimer = null;
    let lastTapTime = 0;
    let lastTapSide = null;
    let ctlSock = deps.ctlSock || null;
    let ctlBuf = '';
    let ctlRetryTimer = null;
    let shuttingDown = false;
    let videoRegistered = false;
    let videoFileIno = -1;
    let videoRegisterTimer = null;
    let playStartTimer = null;
    let playAttemptSeq = 0;
    let screenVisible = true;
    let closedByHmi = false;
    let gpuBox = { x: 0, y: 76, w: boxW, h: boxH };

    const carAudio = deps.carAudio || createCarAudio({
        commandControl: deps.commandControl,
        routingObserver: deps.routingObserver,
        dataDir: dataDir,
        log: log,
    });

    const gpu = deps.gpu || new RenderClient('idrive78_player', log, { kit: kit });

    function sendCtl(obj) {
        if (ctlSock && !ctlSock.destroyed && ctlSock.writable) {
            try { ctlSock.write(JSON.stringify(obj) + '\n'); } catch (_) {}
        }
    }

    function frameFileStat() {
        try {
            const st = fs.statSync(FRAME_FILE);
            return st.isFile() ? st : null;
        } catch (_) { return null; }
    }

    /* mgu-render opens the frame file when it receives VIDEO and refuses the
     * registration when the file is not there yet. The daemon spawns the
     * engine only after the play command, so on the first play the file does
     * not exist when the player screen is drawn: keep retrying until the
     * engine writes its first frame, otherwise the video op draws nothing for
     * the whole playback. */
    function scheduleVideoRegister() {
        if (videoRegisterTimer || shuttingDown) return;
        videoRegisterTimer = setTimeout(function () {
            videoRegisterTimer = null;
            if (!state.playing || state.screen !== 'player') return;
            syncVideoRegistration();
            if (videoRegistered) redraw();
        }, 200);
        /* Do not keep the process alive just because a frame file is late. */
        if (videoRegisterTimer.unref) videoRegisterTimer.unref();
    }

    function syncVideoRegistration() {
        const want = state.screen === 'player' && state.playing && state.videoAllowed;
        if (!want) {
            if (videoRegistered && gpu.ready) {
                gpu.video(VIDEO_ID, null);
                videoRegistered = false;
                videoFileIno = -1;
            }
            return;
        }
        if (!gpu.ready) return;
        const st = frameFileStat();
        if (!st) {
            scheduleVideoRegister();
            return;
        }
        /* st.ino changes when the engine recreates the file (a new playback),
         * and a renderer holding the old file would freeze on its last frame. */
        if (!videoRegistered || st.ino !== videoFileIno) {
            videoRegistered = true;
            videoFileIno = st.ino;
            gpu.video(VIDEO_ID, FRAME_FILE);
            diag('video registered ' + FRAME_FILE);
        }
    }

    function redraw() {
        if (!gpu.ready) return;
        syncVideoRegistration();
        const r = ui.renderFrame(state, boxW, boxH);
        lastItems = r.items;
        gpu.frame(r.rec);
    }

    function pokeOsd() {
        state.osdVisible = true;
        if (osdTimer) clearTimeout(osdTimer);
        if (state.screen === 'player' && !state.paused && state.videoAllowed) {
            osdTimer = setTimeout(function () {
                state.osdVisible = false;
                redraw();
            }, OSD_HIDE_MS);
        }
        redraw();
    }

    function stopPlayback() {
        playAttemptSeq++;
        if (playStartTimer) { clearTimeout(playStartTimer); playStartTimer = null; }
        if (videoRegisterTimer) { clearTimeout(videoRegisterTimer); videoRegisterTimer = null; }
        if (currentFile) savePosition(currentFile, state.pos, state.dur);
        state.playing = false;
        state.paused = false;
        state.screen = 'browser';
        state.audioPending = false;
        state.notice = '';
        state.focusIdx = 0;
        syncVideoRegistration();
        sendCtl({ op: 'stop' });
        carAudio.release();
        redraw();
    }

    const safety = createSafetyGuard({
        vim: state.vim,
        onPolicyChange: function (allowed) {
            state.videoAllowed = allowed;
            if (state.playing) {
                sendCtl({ op: 'video', on: allowed });
                syncVideoRegistration();
                if (!allowed) state.osdVisible = true;
                redraw();
            }
        },
        onExit: function () {
            if (state.playing) stopPlayback();
        },
    });

    function playFile(f) {
        const attempt = ++playAttemptSeq;
        if (playStartTimer) { clearTimeout(playStartTimer); playStartTimer = null; }
        currentFile = f;
        state.audioError = '';
        state.notice = '';
        state.audioPending = true;
        state.title = f.name;
        state.screen = 'player';
        state.playing = true;
        state.paused = false;
        state.focusIdx = 3; /* Play/Pause */
        const saved = positions[f.name + ':' + f.size];
        const startPos = (saved && saved.pos > 5 && (!saved.dur || saved.pos < saved.dur - 15)) ? saved.pos : 0;
        const routeWaitMs = typeof deps.audioRouteWaitMs === 'number' ? Math.max(0, deps.audioRouteWaitMs) : AUDIO_ROUTE_WAIT_MS;
        let commandSent = false;

        /* AudioManager is optional for video. Some MGU firmware never answers
         * one of its SOME/IP calls; never make the video start depend on that. */
        const startEngine = function (audioRouteError, timedOut) {
            if (commandSent) return;
            if (attempt !== playAttemptSeq || !state.playing) {
                if (!state.playing && !audioRouteError && carAudio.isConnected && carAudio.isConnected()) carAudio.release();
                return;
            }
            commandSent = true;
            if (playStartTimer) { clearTimeout(playStartTimer); playStartTimer = null; }
            state.audioPending = false;
            if (audioRouteError || timedOut) {
                const why = timedOut ? 'AudioManager timeout' : String(audioRouteError.message || audioRouteError);
                state.audioError = why;
                state.audioShort = 'NO AUDIO';
                state.audioLabel = 'Video only: audio routing unavailable';
                state.notice = 'Audio indisponibil. Pornesc video fara sunet.';
                log.warn('Audio route unavailable; starting video without waiting: ' + why);
            } else {
                state.notice = '';
                log.info('Audio route ready; starting video playback');
            }
            sendCtl({
                op: 'play',
                source: f.path,
                start: startPos,
                maxW: state.hmi === 'ID8' ? 1920 : 1796,
                maxH: state.hmi === 'ID8' ? 1080 : 720,
                nv12: !!state.nv12,
                gainDb: state.gainDb,
                even: state.even,
            });
            sendCtl({ op: 'video', on: safety.isVideoAllowed() });
            pokeOsd();
        };

        /* Give SmartX/AudioManager a short head start so audio is routed before
         * the decoder opens ALSA. If it stalls, video-only playback still starts. */
        playStartTimer = setTimeout(function () {
            startEngine(new Error('AudioManager did not answer in ' + routeWaitMs + ' ms'), true);
        }, routeWaitMs);

        try {
            const onAudioRoute = function (err, id) {
                if (err) startEngine(err);
                else if (id === -1) startEngine(new Error('AudioManager connection unavailable'));
                else startEngine(null);
            };
            const pending = carAudio.acquire(onAudioRoute);
            if (pending && typeof pending.then === 'function') {
                pending.then(function (id) {
                    if (id === -1) startEngine(new Error('AudioManager connection unavailable'));
                    else startEngine(null);
                }, startEngine);
            }
        } catch (e) {
            startEngine(e);
        }

        /* The browser must leave immediately. Previously this redraw waited
         * for the AudioManager callback too, so a stalled route left the file
         * list on screen and looked like the Play action did nothing. */
        pokeOsd();
    }

    function runAction(act) {
        if (!act) return;
        if (act.type === 'refresh') {
            sendCtl({ op: 'scan_usb' });
        } else if (act.type === 'page') {
            state.page = Math.max(0, state.page + act.delta);
            state.focusIdx = 0;
            redraw();
        } else if (act.type === 'play_idx') {
            const f = state.files[act.index];
            if (f) playFile(f);
        } else if (act.type === 'back') {
            stopPlayback();
        } else if (act.type === 'toggle_pause') {
            state.paused = !state.paused;
            sendCtl({ op: state.paused ? 'pause' : 'resume' });
            pokeOsd();
        } else if (act.type === 'seek_rel') {
            const target = Math.max(0, Math.min(state.dur || 999999, state.pos + act.delta));
            state.pos = target;
            sendCtl({ op: 'seek', sec: target });
            pokeOsd();
        } else if (act.type === 'next_aspect') {
            const modes = ['fit', 'fill', '16_9', '4_3'];
            state.aspect = modes[(modes.indexOf(state.aspect) + 1) % modes.length];
            saveSettings();
            pokeOsd();
        } else if (act.type === 'toggle_dsp') {
            state.even = !state.even;
            state.gainDb = state.even ? 9 : 0;
            sendCtl({ op: 'even', on: state.even });
            sendCtl({ op: 'gain', db: state.gainDb });
            saveSettings();
            if (state.screen === 'player') pokeOsd(); else redraw();
        } else if (act.type === 'toggle_vim') {
            state.vim = !state.vim;
            safety.setVim(state.vim);
            saveSettings();
            if (state.screen === 'player') pokeOsd(); else redraw();
        } else if (act.type === 'toggle_debug') {
            state.debugVisible = !state.debugVisible;
            redraw();
        } else if (act.type === 'next_audio') {
            if (state.audioTracks.length > 1) {
                const cur = state.audioTracks.findIndex(function (t) { return t.id === state.audioIdx; });
                const next = state.audioTracks[(cur + 1) % state.audioTracks.length];
                if (next) sendCtl({ op: 'audio_track', idx: next.id });
            }
            pokeOsd();
        }
    }

    function connectCtl() {
        if (shuttingDown || (ctlSock && !ctlSock.destroyed)) return;
        if (ctlRetryTimer) { clearTimeout(ctlRetryTimer); ctlRetryTimer = null; }
        ctlSock = net.createConnection(CTL_SOCK);
        const sock = ctlSock;
        sock.on('connect', function () {
            diag('daemon connected');
            sendCtl({ op: 'scan_usb' });
        });
        sock.on('data', function (chunk) {
            ctlBuf += chunk.toString('utf8');
            let nl;
            while ((nl = ctlBuf.indexOf('\n')) >= 0) {
                const line = ctlBuf.slice(0, nl).trim();
                ctlBuf = ctlBuf.slice(nl + 1);
                if (!line) continue;
                try {
                    const ev = JSON.parse(line);
                    if (ev.ev === 'usb') {
                        state.mountsCount = (ev.mounts || []).length;
                        state.files = (ev.items || []).map(function (it) {
                            const sv = positions[it.name + ':' + it.size];
                            if (sv) { it.resumePos = sv.pos; it.resumeDur = sv.dur; }
                            return it;
                        });
                        redraw();
                    } else if (ev.ev === 'open') {
                        state.audioPending = false;
                        state.notice = ev.audio_error ? 'Video pornit fara sunet.' : '';
                        state.vw = ev.w || 1280;
                        state.vh = ev.h || 720;
                        state.dur = ev.dur || 0;
                        state.hw = !!ev.hw;
                        state.audioTracks = ev.audio_tracks || [];
                        state.audioIdx = ev.audio_idx;
                        const tr = state.audioTracks.find(function (t) { return t.id === ev.audio_idx; });
                        state.audioError = ev.audio_error || '';
                        state.audioShort = state.audioError ? 'NO AUDIO' : (tr ? (tr.lang || tr.codec).toUpperCase() : 'Audio');
                        state.audioLabel = state.audioError ? 'Video only: audio output unavailable' : (tr ? (tr.codec.toUpperCase() + ' ' + tr.ch + 'ch') : '');
                        diag('stream ' + state.vw + 'x' + state.vh + (state.hw ? ' hw' : ' sw') +
                            ' audio=' + (state.audioError ? 'error' : String(state.audioIdx)));
                        if (state.audioError) log.warn('player audio unavailable: ' + state.audioError);
                        redraw();
                    } else if (ev.ev === 'tick') {
                        state.pos = ev.pos || 0;
                        state.dur = ev.dur || state.dur;
                        state.paused = !!ev.paused;
                        if (state.osdVisible || !state.videoAllowed) redraw();
                    } else if (ev.ev === 'audio_track') {
                        state.audioIdx = ev.id;
                        state.audioShort = String(ev.codec || 'AUD').toUpperCase();
                        redraw();
                    } else if (ev.ev === 'end') {
                        stopPlayback();
                    } else if (ev.ev === 'error') {
                        const message = ev.error || ev.msg || 'unknown error';
                        log.warn('player engine error: ' + message);
                        stopPlayback();
                        state.notice = 'Redare esuata: ' + message;
                        redraw();
                    } else if (ev.ev === 'exit') {
                        if (ev.code && state.playing) {
                            log.warn('player engine exited with code ' + ev.code);
                            stopPlayback();
                            state.notice = 'Motorul video s-a oprit (cod ' + ev.code + ')';
                            redraw();
                        }
                    }
                } catch (_) {}
            }
        });
        sock.on('error', function (e) {
            diag('daemon socket: ' + e.message, 'warn');
        });
        sock.on('close', function () {
            if (ctlSock === sock) ctlSock = null;
            if (shuttingDown || ctlRetryTimer) return;
            diag('daemon disconnected; retrying', 'warn');
            ctlRetryTimer = setTimeout(function () {
                ctlRetryTimer = null;
                connectCtl();
            }, 2000);
        });
    }

    gpu.on('ready', function (screen, info) {
        if (info) {
            /* This app's RHMI state is LT_State_Wide (ID7) / LT_State_Wide_List
             * (ID8), not LT_State_A4A_WelcomeApp. The renderer may offer embed
             * on ID7, but embed only works inside that special RHMI template.
             * Use the independent layer on both HMIs. */
            if (!info.modes || info.modes.indexOf('layer') < 0 || !info.appArea) {
                diag('renderer: layer mode unavailable', 'warn');
            } else {
                const box = info.appArea;
                gpu.mode('layer');
                gpuBox = box;
                boxW = box.w;
                boxH = box.h;
                state.hmi = boxW >= 2400 ? 'ID8' : 'ID7';
                state.nv12 = !!info.videoNv12;
                diag('renderer ready ' + state.hmi + ' layer=' + boxW + 'x' + boxH +
                    ' video=' + (info.video ? 'yes' : 'no') + (state.nv12 ? ' nv12' : ''));
                gpu.place({ x: box.x, y: box.y, w: box.w, h: box.h, scale: 1, ox: 0, oy: 0 });
                if (screenVisible) {
                    gpu.claim([{ x: 0, y: 0, w: boxW, h: boxH }]);
                    gpu.grab(true);
                }
            }
        }
        if (screenVisible) {
            gpu.show(true);
            redraw();
        }
        if (!keepaliveTimer && !(gpu.opts && gpu.opts.file)) {
            keepaliveTimer = setInterval(function () {
                if (!gpu.ready || !screenVisible) return;
                if (typeof gpu.alive === 'function') gpu.alive();
                else gpu.show(true);
            }, KEEPALIVE_MS);
        }
    });

    gpu.on('touch', function (phase, x, y) {
        if (phase !== 'up') return;
        if (state.screen === 'player' && !state.osdVisible && state.videoAllowed) {
            const now = Date.now();
            const side = x < boxW / 3 ? 'L' : (x > boxW * 2 / 3 ? 'R' : 'C');
            if (side !== 'C' && side === lastTapSide && now - lastTapTime < 450) {
                runAction({ type: 'seek_rel', delta: side === 'L' ? -10 : 10 });
                lastTapTime = now;
                return;
            }
            lastTapTime = now;
            lastTapSide = side;
            pokeOsd();
            return;
        }
        for (let i = 0; i < lastItems.length; i++) {
            const it = lastItems[i];
            if (x >= it.x && x <= it.x + it.w && y >= it.y && y <= it.y + it.h) {
                state.focusIdx = i;
                if (it.act && it.act.type === 'scrub' && state.dur > 0) {
                    const ratio = Math.max(0, Math.min(1, (x - it.act.x) / it.act.w));
                    const target = ratio * state.dur;
                    state.pos = target;
                    sendCtl({ op: 'seek', sec: target });
                    pokeOsd();
                } else {
                    runAction(it.act);
                }
                return;
            }
        }
        if (state.screen === 'player') {
            state.osdVisible = false;
            redraw();
        }
    });

    gpu.on('ccu', function (ev) {
        if (!ev) return;
        if (ev.knob) {
            if (state.screen === 'player' && !state.osdVisible && state.videoAllowed) {
                runAction({ type: 'seek_rel', delta: ev.knob * 10 });
                return;
            }
            if (lastItems.length > 0) {
                state.focusIdx = (state.focusIdx + ev.knob + lastItems.length * 10) % lastItems.length;
                redraw();
            }
        } else if (ev.press === 1) {
            if (state.screen === 'player' && !state.osdVisible && state.videoAllowed) {
                pokeOsd();
            } else if (lastItems[state.focusIdx]) {
                runAction(lastItems[state.focusIdx].act);
            }
        } else if (ev.tilt === 'SOUTH' || ev.tilt === 'EAST') {
            if (lastItems.length > 0) {
                state.focusIdx = (state.focusIdx + 1) % lastItems.length;
                redraw();
            }
        } else if (ev.back) {
            if (state.screen === 'player') stopPlayback();
        }
    });

    gpu.on('closed', function () {
        /* mgu-render hides a layer app whose surface the HMI closed (a touch outside the app's claims) and keeps
         * it off until the app sends SHOW again. The app is off screen now, so say so; the next onShown (tile,
         * changeVisibility true) forces the layer back. */
        diag('renderer CLOSED app surface', 'warn');
        closedByHmi = true;
        screenVisible = false;
        safety.setVisible(false);
        if (state.playing) stopPlayback();
    });

    gpu.on('state', function (ev) {
        if (!ev) return;
        diag('renderer state mode=' + String(ev.mode) +
            ' onScreen=' + String(!!ev.onScreen) + ' front=' + String(!!ev.front));
        /* In front but not on screen while we believe we are visible: mgu-render hid the layer (an app silent
         * for 3 s is taken for hung) and only SHOW puts it back. Not after an HMI touch closed us: then the HMI
         * is in control and the next onShown brings the layer back. */
        if (ev.front && !ev.onScreen && screenVisible && !closedByHmi && gpu.ready) {
            gpu.show(true, true);
            if (typeof gpu.alive === 'function') gpu.alive();
        }
    });

    gpu.on('renderer-error', function (message) {
        diag('renderer error: ' + String(message), 'warn');
    });

    gpu.on('close', function () {
        if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
        if (osdTimer) { clearTimeout(osdTimer); osdTimer = null; }
    });

    if (!deps.skipConnect) {
        connectCtl();
        gpu.connect();
        safety.start();
    }

    return {
        state: state,
        gpu: gpu,
        safety: safety,
        carAudio: carAudio,
        playFile: playFile,
        stopPlayback: stopPlayback,
        runAction: runAction,
        redraw: redraw,
        setScreenVisible: function (vis) {
            screenVisible = !!vis;
            diag('RHMI screen ' + (screenVisible ? 'VISIBLE' : 'HIDDEN'));
            safety.setVisible(screenVisible);
            if (!gpu.ready) return;
            if (screenVisible) {
                /* Every entry into the app re-shows the layer: mgu-render keeps a layer app off after the HMI
                 * closed it (SHOW is what brings it back) and hides one that was silent, so SHOW must go out even
                 * when the client believes the layer is already shown. */
                closedByHmi = false;
                gpu.show(true, true);
                gpu.claim([{ x: 0, y: 0, w: boxW, h: boxH }]);
                gpu.grab(true);
                redraw();
                if (typeof gpu.alive === 'function') gpu.alive();
            } else {
                gpu.show(false);
                gpu.claim([]);
                gpu.grab(false);
            }
        },
        setBox: function (w, h) { boxW = w; boxH = h; state.hmi = w >= 2400 ? 'ID8' : 'ID7'; },
        shutdown: function () {
            shuttingDown = true;
            safety.stop();
            if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
            if (osdTimer) { clearTimeout(osdTimer); osdTimer = null; }
            if (playStartTimer) { clearTimeout(playStartTimer); playStartTimer = null; }
            if (ctlRetryTimer) { clearTimeout(ctlRetryTimer); ctlRetryTimer = null; }
            if (videoRegisterTimer) { clearTimeout(videoRegisterTimer); videoRegisterTimer = null; }
            stopPlayback();
            if (ctlSock) try { ctlSock.destroy(); } catch (_) {}
            if (gpu.close) gpu.close();
        },
    };
}

function bootOap() {
    const someipBuilders = require('oap-sdk/src/someip/someipBuilders');
    const logging = require('oap-sdk/src/logging/logging');
    const { createHost } = require('./online-host.js');
    const logger = logging.getSDKLogger();
    const log = {
        info: function (s) { logger.info(String(s)); },
        warn: function (s) { logger.warn(String(s)); },
    };

    /* Node takes the whole process down on a throw in a socket or timer callback; the OAP manager then shows the
     * app's own empty HMI page and every tap on the tile looks dead until it restarts the app. Keep the screen
     * alive and leave the reason where the next start can report it. */
    const noteCrash = function (what, e) {
        const text = what + ': ' + String((e && e.stack) || e);
        log.warn(text);
        try {
            fs.appendFileSync('/dev/shm/idrive78-player.err',
                new Date().toISOString() + ' ' + text + '\n');
        } catch (_) {}
    };
    process.on('uncaughtException', function (e) { noteCrash('uncaught', e); });
    process.on('unhandledRejection', function (e) { noteCrash('unhandled rejection', e); });

    let inst = null;
    createHost({
        states: ['home'],
        log: function (s) { log.info(s); },
        onReady: function () {
            inst = startApp({ log: log });
            someipBuilders.buildAndInitTypedProxy('de.bmw.infotainment.vehicle.Vehicle2', '1', 10000)
                .then(function (vp) {
                    return vp.statusCarSpeed2.subscribe(function (v) {
                        const kmh = (v && typeof v === 'object') ? (v.speed !== undefined ? v.speed : v.value) : v;
                        if (inst) inst.safety.updateSpeed(kmh);
                    });
                })
                .catch(function (e) { log.warn('Vehicle2 unavailable: ' + e); });

            Promise.all([
                someipBuilders.buildAndInitTypedProxy('org.genivi.am.commandinterface.CommandControl', '1', 10000),
                someipBuilders.buildAndInitTypedProxy('org.genivi.am.routinginterface.RoutingControlObserver', '1', 10000),
            ]).then(function (pair) {
                if (inst) inst.carAudio.setProxies(pair[0], pair[1]);
            }).catch(function (e) { log.warn('AudioManager unavailable: ' + e); });

            if (inst && inst.gpu && !inst.gpu.ready) {
                return new Promise(function (resolve) {
                    let done = false;
                    const finish = function () {
                        if (done) return;
                        done = true;
                        clearTimeout(timer);
                        inst.gpu.removeListener('ready', finish);
                        resolve();
                    };
                    const timer = setTimeout(finish, 1200);
                    inst.gpu.once('ready', finish);
                });
            }
        },
        onShown: function () {
            if (inst) inst.setScreenVisible(true);
        },
        onHidden: function () {
            if (inst) inst.setScreenVisible(false);
        },
        onShutdown: function () {
            if (inst) inst.shutdown();
        },
    });
}

const isMainEntry = typeof require.main === 'undefined' || require.main === module;
if (isMainEntry && !process.env.IDRIVE78_NO_AUTOSTART) {
    let hasSdk = false;
    try { require('oap-sdk/src/core/OnlineApp.js'); hasSdk = true; } catch (_) {}
    if (hasSdk) bootOap();
    else startApp();
}

module.exports = { startApp: startApp };
