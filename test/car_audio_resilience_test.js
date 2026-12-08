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

/* The oap-sdk proxy's call form is not documented; the car refused ours with "Invalid timeout" (a non-number where
 * the native callMethod wants the timeout). Every form a proxy may have must connect the route, and a fake proxy
 * refuses arguments of the wrong form the way the native binding does. */
const ROUTE_CALLS = ['getListMainConnections', 'hookSourceAvailablityStatusChange', 'connect'];
const REPLIES = {
    getListMainConnections: { listConnections: [] },
    connect: { mainConnectionID: 7, error: 'E_OK' },
    disconnect: { error: 'E_OK' },
    hookSourceAvailablityStatusChange: {},
};
const INPUTS = {
    getListMainConnections: [],
    connect: ['sourceID', 'sinkID'],
    disconnect: ['mainConnectionID'],
    hookSourceAvailablityStatusChange: ['sourceID', 'availability'],
};
function badTimeout(name) {
    return Promise.reject(new Error('Proxy[X@1]::' + name + ' failed due to Error: Invalid timeout'));
}
function nativeCall(calls) {
    /* the native binding: callMethod(name, struct, timeoutMs) */
    return function (name, params, timeout) {
        if (typeof timeout !== 'number' || !params || typeof params !== 'object') return badTimeout(name);
        calls.push(name + ' ' + JSON.stringify(params));
        return Promise.resolve(REPLIES[name]);
    };
}
function structProxy(calls, names) {
    const p = {};
    names.forEach(function (name) {
        p[name] = function (args, timeout) {
            if (typeof timeout !== 'number' || !args || typeof args !== 'object') return badTimeout(name);
            calls.push(name + ' ' + JSON.stringify(args));
            return Promise.resolve(REPLIES[name]);
        };
    });
    return p;
}
function positionalProxy(calls, names) {
    const p = {};
    names.forEach(function (name) {
        p[name] = function () {
            const a = Array.prototype.slice.call(arguments);
            const timeout = a[INPUTS[name].length];
            if (typeof timeout !== 'number') return badTimeout(name);
            const params = {};
            INPUTS[name].forEach(function (n, i) { params[n] = a[i]; });
            calls.push(name + ' ' + JSON.stringify(params));
            return Promise.resolve(REPLIES[name]);
        };
    });
    return p;
}
async function routeThrough(label, cmd, obs, calls) {
    const audio = createCarAudio({ dataDir: tempDir(), commandControl: cmd, routingObserver: obs, log: log });
    const id = await audio.acquire();
    assert.strictEqual(id, 7, label + ': the route connects');
    assert.deepStrictEqual(calls.map(function (c) { return c.split(' ')[0]; }), ROUTE_CALLS, label + ': calls in order');
    assert.ok(calls.indexOf('connect {"sourceID":287,"sinkID":1024}') >= 0, label + ': connect 287 -> 1024: ' + calls.join(' | '));
    await audio.release();
    assert.ok(calls.indexOf('disconnect {"mainConnectionID":7}') >= 0, label + ': disconnects its own id');
    return audio;
}

async function testSdkProxyForms() {
    const cmdNames = ['getListMainConnections', 'connect', 'disconnect'];
    const obsNames = ['hookSourceAvailablityStatusChange'];
    let calls = [];
    /* a typed proxy over the native one (the call RNZ Cast made on the car); its own methods would fail */
    const cmdT = positionalProxy([], cmdNames); cmdT.getListMainConnections = function () { return badTimeout('x'); };
    cmdT._someIpProxy = { callMethod: nativeCall(calls) };
    const obsT = { _someIpProxy: { callMethod: nativeCall(calls) }, hookSourceAvailablityStatusChange: function () { return badTimeout('y'); } };
    const a = await routeThrough('raw', cmdT, obsT, calls);
    assert.ok(/call=raw/.test(a.describe()), a.describe());

    calls = [];
    await routeThrough('positional', positionalProxy(calls, cmdNames), positionalProxy(calls, obsNames), calls);

    calls = [];
    const b = await routeThrough('struct', structProxy(calls, cmdNames), structProxy(calls, obsNames), calls);
    assert.ok(/call=struct/.test(b.describe()), b.describe());
}

/* Play, Stop, Play: the second acquire must wait until the first route is fully released, or the old
 * A_UNAVAILABLE lands after the new A_AVAILABLE + connect and the source is unavailable under the new route. */
async function testAcquireWaitsForRelease() {
    const calls = [];
    let finishDisconnect = null;
    let nextId = 28;
    const cmd = {
        getListMainConnections: function () { calls.push('list'); return Promise.resolve({ listConnections: [] }); },
        connect: function (a) { if (!a || typeof a !== 'object') return Promise.reject(new Error('Invalid argument')); calls.push('connect#' + nextId); return Promise.resolve({ mainConnectionID: nextId++, error: 'E_OK' }); },
        disconnect: function (a) {
            if (!a || typeof a !== 'object') return Promise.reject(new Error('Invalid argument'));
            calls.push('disconnect#' + a.mainConnectionID);
            return new Promise(function (resolve) { finishDisconnect = function () { resolve({ error: 'E_OK' }); }; });
        },
    };
    const obs = {
        hookSourceAvailablityStatusChange: function (a) {
            if (!a || typeof a !== 'object') return Promise.reject(new Error('Invalid argument'));
            calls.push(a.availability.availability);
            return Promise.resolve({});
        },
    };
    const audio = createCarAudio({ dataDir: tempDir(), commandControl: cmd, routingObserver: obs, log: log });
    assert.strictEqual(await audio.acquire(), 28);
    audio.release();
    const second = audio.acquire();
    await delay(20);
    assert.ok(calls.indexOf('connect#29') < 0, 'no new connect while the old route is still being released: ' + calls.join(' '));
    finishDisconnect();
    assert.strictEqual(await second, 29);
    const tail = calls.slice(calls.indexOf('disconnect#28'));
    assert.deepStrictEqual(tail, ['disconnect#28', 'A_UNAVAILABLE', 'list', 'A_AVAILABLE', 'connect#29'],
        'release finishes (A_UNAVAILABLE) before the next route is set up: ' + calls.join(' '));
}

(async function () {
    await testConcurrentAcquireSharesCallback();
    console.log('PASS  car_audio concurrent acquire notifies every caller');
    await testAudioManagerCallTimeout();
    console.log('PASS  car_audio SOME/IP timeout resolves unavailable route');
    await testSdkProxyForms();
    console.log('PASS  car_audio connects through raw, positional and struct oap-sdk proxy forms');
    await testAcquireWaitsForRelease();
    console.log('PASS  car_audio: Play after Stop waits for the old route to be released');
})().catch(function (err) {
    console.error(err && err.stack || err);
    process.exitCode = 1;
});
