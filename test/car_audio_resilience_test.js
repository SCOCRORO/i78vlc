'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCarAudio } = require('../apps/idrive78_player/src/car_audio.js');

const log = { info: function () {}, warn: function () {} };
const tempDir = function () { return fs.mkdtempSync(path.join(os.tmpdir(), 'i78-audio-')); };
const delay = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

async function testConcurrentAcquireSharesCallback() {
    let releaseList;
    const cmd = {
        getListMainConnections: function () {
            return new Promise(function (resolve) { releaseList = resolve; });
        },
        connect: function () { return Promise.resolve({ amError: 'E_OK', mainConnectionID: 42 }); },
        disconnect: function () { return Promise.resolve({ amError: 'E_OK' }); },
    };
    const obs = { hookSourceAvailablityStatusChange: function () { return Promise.resolve({}); } };
    const audio = createCarAudio({ dataDir: tempDir(), commandControl: cmd, routingObserver: obs, log: log, callTimeoutMs: 200 });
    const callbacks = [];
    const first = audio.acquire(function (err, id) { callbacks.push(['first', err, id]); });
    const second = audio.acquire(function (err, id) { callbacks.push(['second', err, id]); });
    await delay(5);
    assert.strictEqual(typeof releaseList, 'function', 'first route operation reached getListMainConnections');
    releaseList({ listConnections: [] });
    const ids = await Promise.all([first, second]);
    assert.deepStrictEqual(ids, [42, 42]);
    assert.strictEqual(callbacks.length, 2, 'both acquire callers receive their callback');
    assert.strictEqual(callbacks[0][2], 42);
    assert.strictEqual(callbacks[1][2], 42);
    assert.strictEqual(audio.isConnected(), true);
    await audio.release();
}

async function testAudioManagerCallTimeout() {
    const cmd = { getListMainConnections: function () { return new Promise(function () {}); } };
    const obs = { hookSourceAvailablityStatusChange: function () { return Promise.resolve({}); } };
    const audio = createCarAudio({ dataDir: tempDir(), commandControl: cmd, routingObserver: obs, log: log, callTimeoutMs: 20 });
    let callback = null;
    const id = await audio.acquire(function (err, value) { callback = { err: err, id: value }; });
    assert.strictEqual(id, -1, 'a stalled SOME/IP call must fail instead of hanging forever');
    assert.ok(callback && callback.err, 'timeout is delivered to the acquire callback');
    assert.strictEqual(callback.id, -1);
    assert.strictEqual(audio.isConnected(), false);
}

(async function () {
    await testConcurrentAcquireSharesCallback();
    console.log('PASS  car_audio concurrent acquire notifies every caller');
    await testAudioManagerCallTimeout();
    console.log('PASS  car_audio SOME/IP timeout resolves unavailable route');
})().catch(function (err) {
    console.error(err && err.stack || err);
    process.exitCode = 1;
});
