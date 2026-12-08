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

/* Shown in the LOG panel, so a photo of it says which build runs. Bumped with the package version. */
const APP_VERSION = '0.1.15';
const CTL_SOCK = process.env.IDRIVE78_CTL_SOCK || '/run/idrive78-player/ctl.sock';
const VIDEO_ID = 1;
const FRAME_FILE = process.env.IDRIVE78_FRAME_FILE || '/dev/shm/mgu-video-idrive78';
const KEEPALIVE_MS = 800;
const OSD_HIDE_MS = 4000;
const AUDIO_ROUTE_WAIT_MS = 2000;
/* AudioManager can be "not there yet" when the app starts (its SOME/IP provider is found a few seconds after
 * the tile is opened). The video must not wait for it, so a failed route is retried while playback runs. */
const AUDIO_RETRY_MS = 4000;
const AUDIO_RETRY_MAX = 15;
const VOLUME_STEP = 0.1;

function defaultDataDir() {
    if (typeof process.getuid === 'function') {
        const p = '/var/opt/public/oap/oap_' + process.getuid() + '/data';
        try { if (fs.statSync(p).isDirectory()) return p; } catch (_) {}
    }
    return '/tmp';
}

/* FrontCCU deflection codes (RotaryEncoderStateFront.frontRotaryEncoderDeflection), as the idrive7 kit reads them. */
const CCU_TILT = { 1: 'N', 2: 'N', 4: 'E', 5: 'E', 7: 'S', 8: 'S', 10: 'W', 11: 'W' };

/** One X_CCU event against the previous state: { state, knob (signed steps), press (went down), tilt (new) }. */
function decodeCcu(last, ev) {
    const k = Number(ev.knob) & 0xffff;
    const pb = Number(ev.press);
    const df = Number(ev.tilt);
    const st = { k: k, pb: pb, df: df };
    if (pb === 15 && df === 15) return { state: last, knob: 0, press: false, tilt: null };
    let d = 0;
    if (last && k !== 0xffff && last.k !== 0xffff) {
        d = ((k - last.k + 32768) & 0xffff) - 32768;
        if (Math.abs(d) > 64) d = 0; /* counter reset */
    }
    const down = function (x) { return x === 1 || x === 2; };
    const press = down(pb) && !(last && down(last.pb));
    const t = CCU_TILT[df] || null;
    const tilt = t && !(last && CCU_TILT[last.df] === t) ? t : null;
    return { state: st, knob: d, press: press, tilt: tilt };
}

function startApp(deps) {
    deps = deps || {};
    const log = deps.log || console;
    const dataDir = deps.dataDir || defaultDataDir();
    const posFile = path.join(dataDir, 'positions.json');
    const cfgFile = path.join(dataDir, 'settings.json');

    let positions = {};
    try { positions = JSON.parse(fs.readFileSync(posFile, 'utf8')); } catch (_) {}

    let savedCfg = { vim: true, even: true, gainDb: 9, aspect: 'fit', volume: 1 };
    try {
        const j = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        if (j && typeof j === 'object') {
            if (typeof j.vim === 'boolean') savedCfg.vim = j.vim;
            if (typeof j.even === 'boolean') savedCfg.even = j.even;
            if (typeof j.gainDb === 'number') savedCfg.gainDb = j.gainDb;
            if (typeof j.aspect === 'string') savedCfg.aspect = j.aspect;
            if (typeof j.volume === 'number') savedCfg.volume = Math.max(0, Math.min(1, j.volume));
        }
    } catch (_) {}

    function saveSettings() {
        try {
            fs.writeFileSync(cfgFile, JSON.stringify({
                vim: state.vim,
                even: state.even,
                gainDb: state.gainDb,
                aspect: state.aspect,
                volume: state.volume,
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
        volume: savedCfg.volume,
        audioTracks: [],
        audioIdx: -1,
        audioLabel: '',
        audioShort: 'Audio',
        audioError: '',
        audioRouteError: '',
        audioPending: false,
        notice: '',
        debugVisible: false,
        debugLogs: [],
        videoId: VIDEO_ID,
        appVersion: APP_VERSION,
    };

    function diag(message, level) {
        const line = new Date().toISOString().slice(11, 19) + ' ' + String(message);
        state.debugLogs.push(line);
        if (state.debugLogs.length > 12) state.debugLogs.shift();
        const fn = level === 'warn' ? log.warn : log.info;
        if (fn) fn.call(log, String(message));
        /* Only the open LOG panel shows the line: no frame otherwise. Deferred and coalesced, since diag is called
         * from inside redraw (video registration) and in bursts. */
        if (state.debugVisible) scheduleRedraw();
    }

    let redrawPending = false;
    function scheduleRedraw() {
        if (redrawPending) return;
        redrawPending = true;
        setImmediate(function () {
            redrawPending = false;
            if (!shuttingDown && gpu && gpu.ready) redraw();
        });
    }

    let currentFile = null;
    let lastPosSave = 0;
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
    let audioRetryTimer = null;
    let audioRetryCount = 0;
    let audioEngineError = '';
    let audioEngineRestarts = 0;
    let audioEngineRestartTimer = null;
    let screenVisible = true;
    let closedByHmi = false;
    /* The HMI shows the app's page (host onShown/onHidden), apart from screenVisible (our layer on screen): a touch
     * outside the layer closes it (CLOSED) while the page stays, e.g. the HMI's back arrow on the app's first page. */
    let hostVisible = true;
    let frontGate = false;      /* the renderer knows which app the HMI has in front (X_READY caps 4) */
    let rendererFront = null;   /* X_STATE front: the HMI's ROOT_APP is this app */
    let reshowTimer = null;
    const RESHOW_AFTER_CLOSE_MS = typeof deps.reshowMs === 'number' ? deps.reshowMs : 700;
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
        if (typeof r.pages === 'number' && state.page > r.pages - 1) state.page = Math.max(0, r.pages - 1);
        if (state.focusId) {
            state.focusIdx = r.focusIdx;
            state.focusId = null;
        }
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
        cancelAudioRetry();
        if (audioEngineRestartTimer) { clearTimeout(audioEngineRestartTimer); audioEngineRestartTimer = null; }
        audioEngineError = '';
        audioEngineRestarts = 0;
        if (currentFile) savePosition(currentFile, state.pos, state.dur);
        state.playing = false;
        state.paused = false;
        state.screen = 'browser';
        state.audioPending = false;
        state.audioRouteError = '';
        state.notice = '';
        state.focusIdx = 0;
        syncVideoRegistration();
        sendCtl({ op: 'stop' });
        carAudio.release();
        redraw();
    }

    /* The label on the audio control: the track name, or why there is no sound. */
    function audioShortForTracks() {
        if (!state.audioTracks || !state.audioTracks.length) return 'FARA AUDIO';
        const tr = state.audioTracks.filter(function (t) { return t.id === state.audioIdx; })[0] || state.audioTracks[0];
        return tr ? String(tr.lang || tr.codec || 'Audio').toUpperCase() : 'Audio';
    }

    function cancelAudioRetry() {
        if (audioRetryTimer) { clearTimeout(audioRetryTimer); audioRetryTimer = null; }
    }

    /* One more try at the AudioManager route. The video never waits for it: a route that appears while the
     * file plays is enough, since the engine already writes into the SmartX CarLife PCM. */
    function retryAudioNow() {
        if (shuttingDown || !state.playing) return;
        if (carAudio.isConnected && carAudio.isConnected()) {
            if (audioEngineError) restartEngineForAudio();
            return;
        }
        audioRetryCount++;
        diag('audio route retry ' + audioRetryCount + '/' + AUDIO_RETRY_MAX, 'warn');
        let answered = false;
        const done = function (err, id) {
            if (answered) return;
            answered = true;
            if (shuttingDown || !state.playing) return;
            if (err || id === -1 || id === undefined || id === null) {
                scheduleAudioRetry();
                return;
            }
            diag('audio route connected on retry #' + String(id));
            state.audioError = '';
            state.notice = '';
            if (audioEngineError) {
                /* ALSA was not open at the file's start: the engine has to open the audio output again. */
                restartEngineForAudio();
            } else {
                state.audioShort = audioShortForTracks();
                redraw();
            }
        };
        try {
            const pending = carAudio.acquire(done);
            if (pending && typeof pending.then === 'function') {
                pending.then(function (id) {
                    if (id === -1) done(new Error('AudioManager connection unavailable'));
                }, function (e) { done(e); });
            }
        } catch (e) {
            done(e);
        }
    }

    function scheduleAudioRetry() {
        if (shuttingDown || audioRetryTimer || !state.playing) return;
        if (audioRetryCount >= AUDIO_RETRY_MAX) return;
        if (carAudio.isConnected && carAudio.isConnected()) return;
        const wait = typeof deps.audioRetryMs === 'number' ? Math.max(10, deps.audioRetryMs) : AUDIO_RETRY_MS;
        audioRetryTimer = setTimeout(function () {
            audioRetryTimer = null;
            retryAudioNow();
        }, wait);
        if (audioRetryTimer.unref) audioRetryTimer.unref();
    }

    /* The engine said the audio output could not be opened; the route is up now, so start it again at the
     * position reached. The video keeps playing: the engine only re-opens the frame file. */
    function restartEngineForAudio() {
        if (shuttingDown || !state.playing || !currentFile) return;
        const pos = Math.max(0, state.pos || 0);
        audioEngineError = '';
        state.audioError = '';
        state.notice = '';
        state.audioPending = false;
        videoRegistered = false;
        videoFileIno = -1;
        diag('audio output available: restarting the engine at ' + Math.round(pos) + 's');
        sendCtl({
            op: 'play',
            source: currentFile.path,
            start: pos,
            maxW: state.hmi === 'ID8' ? 1920 : 1796,
            maxH: state.hmi === 'ID8' ? 1080 : 720,
            nv12: !!state.nv12,
            gainDb: state.gainDb,
            even: state.even,
            volume: state.volume,
        });
        sendCtl({ op: 'video', on: safety.isVideoAllowed() });
        syncVideoRegistration();
        if (!videoRegistered) scheduleVideoRegister();
        redraw();
    }

    /* In-app back (the controller pushed left, WEST): the file list, the previous page, then the HMI. */
    function goBack() {
        if (state.screen === 'player') {
            stopPlayback();
            return;
        }
        if (state.page > 0) {
            state.page--;
            state.focusIdx = 0;
            redraw();
            return;
        }
        if (typeof deps.leaveApp === 'function') {
            try { deps.leaveApp(); } catch (e) { log.warn('leave app: ' + (e && e.message ? e.message : e)); }
        }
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
        cancelAudioRetry();
        if (audioEngineRestartTimer) { clearTimeout(audioEngineRestartTimer); audioEngineRestartTimer = null; }
        audioRetryCount = 0;
        audioEngineError = '';
        audioEngineRestarts = 0;
        audioStatsLast = null;
        lastPosSave = Date.now();
        currentFile = f;
        state.audioError = '';
        state.notice = '';
        state.audioPending = true;
        state.title = f.name;
        state.screen = 'player';
        state.playing = true;
        state.paused = false;
        state.focusId = 'playpause';
        const saved = positions[f.name + ':' + f.size];
        const startPos = (saved && saved.pos > 5 && (!saved.dur || saved.pos < saved.dur - 15)) ? saved.pos : 0;
        const routeWaitMs = typeof deps.audioRouteWaitMs === 'number' ? Math.max(0, deps.audioRouteWaitMs) : AUDIO_ROUTE_WAIT_MS;
        let commandSent = false;

        /* AudioManager is optional for video. Some MGU firmware never answers
         * one of its SOME/IP calls; never make the video start depend on that. */
        const startEngine = function (audioRouteError, timedOut) {
            if (commandSent) {
                /* The route came up after the video already started: no need to restart the engine, it
                 * opened ALSA and keeps writing; only the notice has to go. */
                if (!audioRouteError && !timedOut && attempt === playAttemptSeq && state.playing) {
                    state.audioError = '';
                    state.notice = '';
                    if (!audioEngineError) state.audioShort = audioShortForTracks();
                    redraw();
                } else if (audioRouteError && attempt === playAttemptSeq && state.playing) {
                    scheduleAudioRetry();
                }
                return;
            }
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
                state.notice = 'Video pornit fara sunet. Reincerc automat...';
                log.warn('Audio route unavailable; starting video without waiting: ' + why);
                diag('audio route FAILED: ' + why + (carAudio.describe ? ' [' + carAudio.describe() + ']' : ''), 'warn');
                scheduleAudioRetry();
            } else {
                state.notice = '';
                log.info('Audio route ready; starting video playback');
                diag('audio route 287->1024 connected #' + String(carAudio.connectionId ? carAudio.connectionId() : '?') +
                    (carAudio.describe ? ' ' + carAudio.describe() : ''));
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
                volume: state.volume,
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
            /* the focus stays on the page button pressed, so Pagina > / < can be pressed again; redraw clamps the
             * page to the last one */
            state.focusId = act.delta > 0 ? 'next_page' : 'prev_page';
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
        } else if (act.type === 'vol_rel') {
            const step = typeof act.step === 'number' ? act.step : 1;
            state.volume = Math.max(0, Math.min(1, Math.round((state.volume + step * VOLUME_STEP) * 100) / 100));
            sendCtl({ op: 'volume', v: state.volume });
            saveSettings();
            if (state.screen === 'player') pokeOsd(); else redraw();
        } else if (act.type === 'retry_audio') {
            audioRetryCount = 0;
            cancelAudioRetry();
            if (carAudio.isConnected && carAudio.isConnected() && audioEngineError) {
                restartEngineForAudio();
            } else {
                if (!(carAudio.isConnected && carAudio.isConnected())) state.notice = 'Reincerc sunetul...';
                retryAudioNow();
                pokeOsd();
            }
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
            if (state.audioError || !state.audioTracks.length) {
                runAction({ type: 'retry_audio' });
                return;
            }
            if (state.audioTracks.length > 1) {
                const cur = state.audioTracks.findIndex(function (t) { return t.id === state.audioIdx; });
                const next = state.audioTracks[(cur + 1) % state.audioTracks.length];
                if (next) sendCtl({ op: 'audio_track', idx: next.id });
            }
            pokeOsd();
        }
    }

    /* The engine's audio counters (tick): xruns (underruns), frames dropped for a full buffer or for lateness,
     * the buffer fill and the drift correction. Into the LOG when a drop counter moves, at most every 10 s, so
     * crackle can be told apart from the route. */
    let audioStatsLast = null;
    let audioStatsAt = 0;
    function noteAudioStats(ev) {
        if (typeof ev.axrun !== 'number') return;
        const cur = { x: ev.axrun, f: ev.afull || 0, l: ev.adrop || 0 };
        const last = audioStatsLast;
        audioStatsLast = cur;
        if (!last) return;
        const moved = cur.x !== last.x || cur.f !== last.f || cur.l !== last.l;
        const now = Date.now();
        if (!moved || now - audioStatsAt < 10000) return;
        audioStatsAt = now;
        diag('audio xrun=' + cur.x + ' full=' + cur.f + ' late=' + cur.l +
            ' fill=' + String(ev.afill) + 'ms comp=' + String(ev.acomp), 'warn');
    }

    /* One event from the daemon (the engine's, forwarded): the USB list, a file opened, progress, the end. */
    function handleDaemonEvent(ev) {
        if (!ev || typeof ev !== 'object') return;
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
            state.vw = ev.w || 1280;
            state.vh = ev.h || 720;
            state.dur = ev.dur || 0;
            state.hw = !!ev.hw;
            state.audioTracks = ev.audio_tracks || [];
            state.audioIdx = ev.audio_idx;
            const tr = state.audioTracks.find(function (t) { return t.id === ev.audio_idx; });
            audioEngineError = ev.audio_error || '';
            if (audioEngineError) {
                /* ALSA did not open when the file started. Try once more now that the route may be
                 * up; the app would otherwise stay silent for the whole film. */
                state.audioError = audioEngineError;
                if (!state.audioRouteError && audioEngineRestarts < 1 &&
                    carAudio.isConnected && carAudio.isConnected()) {
                    audioEngineRestarts++;
                    if (audioEngineRestartTimer) clearTimeout(audioEngineRestartTimer);
                    audioEngineRestartTimer = setTimeout(function () {
                        audioEngineRestartTimer = null;
                        restartEngineForAudio();
                    }, 3000);
                    if (audioEngineRestartTimer.unref) audioEngineRestartTimer.unref();
                }
            } else if (state.audioRouteError) {
                state.audioError = state.audioRouteError;
            } else {
                state.audioError = '';
            }
            state.notice = state.audioError ? 'Video pornit fara sunet. Reincerc...' : '';
            if (state.audioError) state.audioShort = 'NO AUDIO';
            else if (!state.audioTracks.length) state.audioShort = 'FARA AUDIO';
            else state.audioShort = tr ? String(tr.lang || tr.codec).toUpperCase() : 'Audio';
            state.audioLabel = state.audioError ? 'Video only: audio output unavailable' :
                (!state.audioTracks.length ? 'Fisierul nu are pista audio' :
                    (tr ? (String(tr.codec || '').toUpperCase() + ' ' + (tr.ch || '?') + 'ch') : ''));
            diag('stream ' + state.vw + 'x' + state.vh + (state.hw ? ' hw' : ' sw') +
                ' audio=' + (state.audioError ? 'error' : String(state.audioIdx)) +
                (ev.audio ? ' dev=' + String(ev.audio) : '') +
                (state.audioError ? ' (' + state.audioError + ')' : ''));
            if (state.audioError) log.warn('player audio unavailable: ' + state.audioError);
            redraw();
        } else if (ev.ev === 'tick') {
            noteAudioStats(ev);
            const shownBefore = Math.floor(state.pos) + ':' + Math.floor(state.dur) + ':' + state.paused;
            state.pos = ev.pos || 0;
            state.dur = ev.dur || state.dur;
            state.paused = !!ev.paused;
            /* A killed app (HMI, ignition off) never reaches Stop: keep the resume point every 30 s. */
            const nowMs = Date.now();
            if (state.playing && currentFile && nowMs - lastPosSave >= 30000) {
                lastPosSave = nowMs;
                savePosition(currentFile, state.pos, state.dur);
            }
            /* ticks come every 0.5 s; the OSD shows whole seconds, so draw only when they changed */
            const shownNow = Math.floor(state.pos) + ':' + Math.floor(state.dur) + ':' + state.paused;
            if ((state.osdVisible || !state.videoAllowed) && shownNow !== shownBefore) redraw();
        } else if (ev.ev === 'audio_track') {
            state.audioIdx = ev.id;
            state.audioShort = String(ev.codec || 'AUD').toUpperCase();
            state.audioLabel = String(ev.codec || '').toUpperCase();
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
            /* An engine we did not stop that died (non-zero code, or a signal: a crash is code null,
             * signal SIGSEGV/SIGABRT) leaves nothing playing: back to the list with the reason. The
             * daemon marks the engines it stopped itself (stopped: true). */
            const crashed = !ev.stopped && (ev.code || (ev.signal && ev.signal !== 'SIGTERM' && ev.signal !== 'SIGKILL'));
            if (crashed && state.playing) {
                const why = ev.code ? 'cod ' + ev.code : String(ev.signal);
                log.warn('player engine exited: ' + why);
                diag('engine exited: ' + why, 'warn');
                stopPlayback();
                state.notice = 'Motorul video s-a oprit (' + why + ')';
                redraw();
            }
        }
    }

    function connectCtl() {
        if (shuttingDown || (ctlSock && !ctlSock.destroyed)) return;
        if (ctlRetryTimer) { clearTimeout(ctlRetryTimer); ctlRetryTimer = null; }
        ctlSock = net.createConnection(CTL_SOCK);
        const sock = ctlSock;
        /* a half line left by an earlier connection must not be glued to this one's first line */
        ctlBuf = '';
        sock.on('connect', function () {
            diag('daemon connected');
            sendCtl({ op: 'scan_usb' });
        });
        sock.on('data', function (chunk) {
            if (sock !== ctlSock) return;
            ctlBuf += chunk.toString('utf8');
            if (ctlBuf.length > (1 << 20) && ctlBuf.indexOf('\n') < 0) ctlBuf = ''; /* no newline in 1 MiB: junk */
            let nl;
            while ((nl = ctlBuf.indexOf('\n')) >= 0) {
                const line = ctlBuf.slice(0, nl).trim();
                ctlBuf = ctlBuf.slice(nl + 1);
                if (!line) continue;
                try {
                    handleDaemonEvent(JSON.parse(line));
                } catch (e) {
                    /* A malformed line, or a handler that threw: never silently - the state may be half-updated. */
                    diag('daemon event error: ' + (e && e.message ? e.message : e), 'warn');
                }
            }
        });
        sock.on('error', function (e) {
            diag('daemon socket: ' + e.message, 'warn');
        });
        sock.on('close', function () {
            if (ctlSock === sock) ctlSock = null;
            if (shuttingDown || ctlRetryTimer) return;
            diag('daemon disconnected; retrying', 'warn');
            /* the daemon stops the engine when its client goes: nothing plays any more */
            if (state.playing) {
                stopPlayback();
                state.notice = 'Legatura cu motorul video s-a pierdut. Reporneste redarea.';
                redraw();
            }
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
                    ' video=' + (info.video ? 'yes' : 'no') + (state.nv12 ? ' nv12' : '') +
                    ' ccu=' + (info.controller ? 'yes' : 'NO') + ' front=' + (info.frontGate ? 'yes' : 'NO'));
                frontGate = !!info.frontGate;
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

    /* X_CCU carries the raw FrontCCU RotaryEncoderStateFront state, not deltas: knob is a u16 counter, press and
     * tilt are state bytes (press 1/2 = pushed; tilt per TILT; 15/15 = no controller). Every event repeats the
     * whole state, so act on changes only: the knob's step since the last event, a press going down, a new tilt. */
    let ccuLast = null;
    function moveFocus(d) {
        if (!lastItems.length) return;
        state.focusIdx = ((state.focusIdx + d) % lastItems.length + lastItems.length) % lastItems.length;
    }
    gpu.on('ccu', function (ev) {
        if (!ev) return;
        const c = decodeCcu(ccuLast, ev);
        ccuLast = c.state;
        if (!c.knob && !c.press && !c.tilt) return;
        const osdHidden = state.screen === 'player' && !state.osdVisible && state.videoAllowed;
        if (c.tilt === 'W') {
            /* Controller pushed left: back (player -> list -> previous page -> HMI). */
            goBack();
            return;
        }
        if (osdHidden) {
            /* First touch of the controller on a bare video only brings the controls back (with Lista focused
             * on a tilt), so the way out is always one turn/press away. */
            if (c.knob) moveFocus(c.knob);
            pokeOsd();
            return;
        }
        if (c.knob) {
            moveFocus(c.knob);
            if (state.screen === 'player') pokeOsd(); else redraw();
        }
        if (c.tilt === 'S' || c.tilt === 'E' || c.tilt === 'N') {
            moveFocus(c.tilt === 'N' ? -1 : 1);
            if (state.screen === 'player') pokeOsd(); else redraw();
        }
        if (c.press && lastItems[state.focusIdx]) {
            runAction(lastItems[state.focusIdx].act);
        }
    });

    /* The layer back on screen: SHOW (forced: mgu-render keeps a closed or silent layer off until SHOW, even when
     * the client believes it is shown), the touch claim, the controller, a frame and a keepalive. */
    function enterScreen() {
        closedByHmi = false;
        screenVisible = true;
        safety.setVisible(true);
        if (!gpu.ready) return;
        gpu.show(true, true);
        gpu.claim([{ x: 0, y: 0, w: boxW, h: boxH }]);
        gpu.grab(true);
        redraw();
        if (typeof gpu.alive === 'function') gpu.alive();
    }

    function cancelReshow() {
        if (reshowTimer) { clearTimeout(reshowTimer); reshowTimer = null; }
    }

    /* After CLOSED: the touch went to the HMI. If the HMI still shows this app a moment later (its back arrow on
     * the app's first page has nowhere to go, a tap on the status bar), nothing else will bring the layer back -
     * the page did not change, so no visibility event comes - and the user sees only the RHMI title. Show it
     * again then, as the idrive7 kit does. Only where the renderer knows the app in front: without that gate a
     * re-show could cover the HMI menu the touch opened. */
    function scheduleReshow() {
        cancelReshow();
        if (!frontGate || shuttingDown) return;
        reshowTimer = setTimeout(function () {
            reshowTimer = null;
            if (!closedByHmi || !hostVisible || rendererFront !== true || shuttingDown) return;
            diag('HMI still shows the app after CLOSED: layer shown again');
            enterScreen();
        }, RESHOW_AFTER_CLOSE_MS);
        if (reshowTimer.unref) reshowTimer.unref();
    }

    gpu.on('closed', function () {
        /* mgu-render hides a layer app whose surface the HMI closed (a touch outside the app's claims) and keeps
         * it off until the app sends SHOW again. */
        diag('renderer CLOSED app surface', 'warn');
        closedByHmi = true;
        screenVisible = false;
        safety.setVisible(false);
        if (state.playing) stopPlayback();
        scheduleReshow();
    });

    gpu.on('state', function (ev) {
        if (!ev) return;
        rendererFront = !!ev.front;
        diag('renderer state mode=' + String(ev.mode) +
            ' onScreen=' + String(!!ev.onScreen) + ' front=' + String(!!ev.front));
        /* In front but not on screen while we believe we are visible: mgu-render hid the layer (an app silent
         * for 3 s is taken for hung) and only SHOW puts it back. */
        if (ev.front && !ev.onScreen && screenVisible && !closedByHmi && gpu.ready) {
            gpu.show(true, true);
            if (typeof gpu.alive === 'function') gpu.alive();
        }
        /* Closed by a touch and the HMI has (or has again) this app in front: re-show after the settle delay. */
        if (closedByHmi && ev.front && hostVisible) scheduleReshow();
        else if (closedByHmi && !ev.front) cancelReshow();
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
        diag: diag,
        handleDaemonEvent: handleDaemonEvent,
        setScreenVisible: function (vis) {
            hostVisible = !!vis;
            diag('RHMI screen ' + (hostVisible ? 'VISIBLE' : 'HIDDEN'));
            cancelReshow();
            if (hostVisible) {
                /* Every entry into the app re-shows the layer (see enterScreen). */
                enterScreen();
                return;
            }
            screenVisible = false;
            safety.setVisible(false);
            if (!gpu.ready) return;
            gpu.show(false);
            gpu.claim([]);
            gpu.grab(false);
        },
        setBox: function (w, h) { boxW = w; boxH = h; state.hmi = w >= 2400 ? 'ID8' : 'ID7'; },
        shutdown: function () {
            shuttingDown = true;
            cancelReshow();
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
                    const field = vp.statusCarSpeed2;
                    let seen = false;
                    let lastAt = 0;
                    const onSpeed = function (v) {
                        lastAt = Date.now();
                        const kmh = (v && typeof v === 'object') ? (v.speed !== undefined ? v.speed : v.value) : v;
                        /* the struct's shape is not documented: the first value goes to the LOG */
                        if (!seen && inst) { seen = true; inst.diag('speed first value ' + JSON.stringify(v) + ' -> ' + String(kmh)); }
                        if (inst) inst.safety.updateSpeed(kmh);
                    };
                    /* A field may notify only on change: a car standing still would then look stale (> 5 s =
                     * moving) and, with VIM off, lose the video while parked. Read it when no notification came. */
                    if (typeof field.getValue === 'function') {
                        const poll = setInterval(function () {
                            if (Date.now() - lastAt < 2000) return;
                            Promise.resolve().then(function () { return field.getValue(); }).then(onSpeed, function () {});
                        }, 2000);
                        if (poll.unref) poll.unref();
                    }
                    return field.subscribe(onSpeed);
                })
                .catch(function (e) {
                    log.warn('Vehicle2 unavailable: ' + e);
                    if (inst) inst.diag('Vehicle2 (speed) unavailable: ' + e, 'warn');
                });

            Promise.all([
                someipBuilders.buildAndInitTypedProxy('org.genivi.am.commandinterface.CommandControl', '1', 10000),
                someipBuilders.buildAndInitTypedProxy('org.genivi.am.routinginterface.RoutingControlObserver', '1', 10000),
            ]).then(function (pair) {
                if (inst) inst.carAudio.setProxies(pair[0], pair[1]);
                if (inst) inst.diag('AudioManager proxies ready ' + (inst.carAudio.describe ? inst.carAudio.describe() : ''));
            }).catch(function (e) {
                log.warn('AudioManager unavailable: ' + e);
                if (inst) inst.diag('AudioManager unavailable: ' + e, 'warn');
            });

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

module.exports = { startApp: startApp, decodeCcu: decodeCcu };
