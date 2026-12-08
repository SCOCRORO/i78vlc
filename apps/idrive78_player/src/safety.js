'use strict';
/**
 * safety.js - Driving safety, Video-in-Motion (VIM) & Podcast (Audio-Only) guard.
 * Watches Vehicle2.statusCarSpeed2 (parked <= 3 km/h, stale > 5000 ms = moving).
 * When vim=true, video remains active in motion; when vim=false, transitions to Audio-Only.
 * Node 8 compatible.
 */
const MAX_PARKED_KMH = 3.0;
const STALE_MS = 5000;
const INVALID_SPEED = 65535;
const POLL_MS = 250;

function createSafetyGuard(opts) {
    opts = opts || {};
    const nowFn = opts.now || Date.now;
    const onPolicyChange = opts.onPolicyChange || function () {};
    const onExit = opts.onExit || function () {};

    /* No speed yet counts as moving: a parked default would show video for 5 s at start while driving. */
    let speedKmh = null;
    let speedAt = 0;
    let visible = true;
    let focused = true;
    let vim = opts.vim !== undefined ? !!opts.vim : true;
    let videoAllowed = true;
    let timer = null;

    function isParked() {
        if (speedKmh === null || speedKmh === INVALID_SPEED) return false;
        if (nowFn() - speedAt > STALE_MS) return false;
        return speedKmh <= MAX_PARKED_KMH;
    }

    function evaluate() {
        const allow = visible && focused && (vim || isParked());
        if (allow !== videoAllowed) {
            videoAllowed = allow;
            onPolicyChange(videoAllowed, {
                parked: isParked(),
                vim: vim,
                speedKmh: speedKmh,
                visible: visible,
                focused: focused,
            });
        }
        return videoAllowed;
    }

    function setVim(on) {
        vim = !!on;
        evaluate();
    }

    function updateSpeed(kmh) {
        if (typeof kmh === 'number' && !isNaN(kmh) && kmh !== INVALID_SPEED && kmh >= 0) {
            speedKmh = kmh;
            speedAt = nowFn();
        } else {
            speedKmh = null;
        }
        evaluate();
    }

    function setVisible(v) {
        visible = !!v;
        if (!visible) onExit('hidden');
        evaluate();
    }

    function setFocused(f) {
        focused = !!f;
        if (!focused) onExit('blur');
        evaluate();
    }

    function start() {
        if (timer) return;
        timer = setInterval(evaluate, POLL_MS);
    }

    function stop() {
        if (timer) { clearInterval(timer); timer = null; }
    }

    return {
        MAX_PARKED_KMH: MAX_PARKED_KMH,
        STALE_MS: STALE_MS,
        setVim: setVim,
        getVim: function () { return vim; },
        updateSpeed: updateSpeed,
        setVisible: setVisible,
        setFocused: setFocused,
        isParked: isParked,
        isVideoAllowed: function () { return videoAllowed; },
        evaluate: evaluate,
        start: start,
        stop: stop,
    };
}

module.exports = {
    MAX_PARKED_KMH: MAX_PARKED_KMH,
    STALE_MS: STALE_MS,
    createSafetyGuard: createSafetyGuard,
};
