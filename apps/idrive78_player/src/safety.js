'use strict';
/**
 * safety.js - screen guard. Video plays whenever the app is on screen, parked or driving: no speed is read and
 * there is no Video-in-Motion switch (owner's decision, 2026-12-08). What stays is the app leaving the screen:
 * playback stops when the HMI hides the app, so nothing plays behind another screen.
 * Node 8 compatible.
 */
function createSafetyGuard(opts) {
    opts = opts || {};
    const onPolicyChange = opts.onPolicyChange || function () {};
    const onExit = opts.onExit || function () {};

    let visible = true;
    let videoAllowed = true;

    function evaluate() {
        const allow = visible;
        if (allow !== videoAllowed) {
            videoAllowed = allow;
            onPolicyChange(videoAllowed, { visible: visible });
        }
        return videoAllowed;
    }

    function setVisible(v) {
        visible = !!v;
        if (!visible) onExit('hidden');
        evaluate();
    }

    return {
        setVisible: setVisible,
        isVideoAllowed: function () { return videoAllowed; },
        evaluate: evaluate,
        start: function () {},
        stop: function () {},
    };
}

module.exports = { createSafetyGuard: createSafetyGuard };
