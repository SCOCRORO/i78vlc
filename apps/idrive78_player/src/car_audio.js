'use strict';
/**
 * car_audio.js - GENIVI AudioManager speaker routing (source 287 CarLife -> sink 1024 MediaSink_Front)
 * over BMW MGU SOME/IP (Promise-based oap-sdk proxies), with cooperative lock & boot_id cleanup.
 * Node 8 compatible.
 */
const fs = require('fs');
const path = require('path');

const SRC_CARLIFE = 287;
const SINK_FRONT = 1024;
const DEFAULT_CALL_TIMEOUT_MS = 5000;
const LOCK_DIR = '/tmp/idrive78-287';

function bootId() {
    try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
    catch (_) { return 'unknown'; }
}

function connections(reply) {
    if (Array.isArray(reply)) return reply;
    if (reply && typeof reply === 'object') {
        const keys = Object.keys(reply);
        for (let i = 0; i < keys.length; i++) {
            if (Array.isArray(reply[keys[i]])) return reply[keys[i]];
        }
    }
    return [];
}

function isOk(reply) {
    if (!reply || typeof reply !== 'object') return false;
    const keys = Object.keys(reply);
    for (let i = 0; i < keys.length; i++) {
        if (/error/i.test(keys[i])) {
            return reply[keys[i]] === 'E_OK' || reply[keys[i]] === 0;
        }
    }
    return true;
}

function invoke(proxy, method, arg, timeoutMs) {
    return new Promise(function (resolve, reject) {
        if (!proxy || typeof proxy[method] !== 'function') {
            reject(new Error('missing method ' + method));
            return;
        }
        let settled = false;
        const finish = function (err, value) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve(value);
        };
        const timer = setTimeout(function () {
            finish(new Error(method + ' timed out after ' + timeoutMs + ' ms'));
        }, timeoutMs || DEFAULT_CALL_TIMEOUT_MS);
        try {
            /* oap-sdk typed proxies: method(args, timeoutMs) -> Promise. The second argument is the SOME/IP call
             * timeout and must be a number: a callback there fails every call with "Invalid timeout". */
            Promise.resolve(proxy[method](arg, timeoutMs || DEFAULT_CALL_TIMEOUT_MS))
                .then(function (res) { finish(null, res); }, finish);
        } catch (e) {
            finish(e);
        }
    });
}

function createCarAudio(opts) {
    opts = opts || {};
    let cmdProxy = opts.commandControl || null;
    let obsProxy = opts.routingObserver || null;
    const dataDir = opts.dataDir || '/tmp';
    const log = opts.log || { info: function () {}, warn: function () {} };
    const stateFile = path.join(dataDir, 'audio-route.json');

    let activeConnId = null;
    let acquirePromise = null;
    const callTimeoutMs = typeof opts.callTimeoutMs === 'number' ? opts.callTimeoutMs : DEFAULT_CALL_TIMEOUT_MS;

    function setProxies(cmd, obs) {
        cmdProxy = cmd || cmdProxy;
        obsProxy = obs || obsProxy;
    }

    function saveRoute(connId) {
        try {
            fs.writeFileSync(stateFile, JSON.stringify({ mainConnectionID: connId, bootId: bootId(), at: Date.now() }));
        } catch (_) {}
    }

    function clearSavedRoute() {
        try { fs.unlinkSync(stateFile); } catch (_) {}
    }

    function writeLock(active) {
        try {
            try { fs.mkdirSync(LOCK_DIR); } catch (e) { if (e.code !== 'EEXIST') throw e; }
            const f = path.join(LOCK_DIR, 'idrive78_player.json');
            if (active) fs.writeFileSync(f, JSON.stringify({ app: 'idrive78_player', at: Date.now() }));
            else fs.unlinkSync(f);
        } catch (_) {}
    }

    function cleanupStale() {
        let saved = null;
        try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) {}
        if (!saved || typeof saved.mainConnectionID !== 'number' || saved.bootId !== bootId() || !cmdProxy) {
            clearSavedRoute();
            return Promise.resolve();
        }
        return invoke(cmdProxy, 'disconnect', { mainConnectionID: saved.mainConnectionID }, callTimeoutMs)
            .catch(function () {})
            .then(function () {
                clearSavedRoute();
                if (!obsProxy) return undefined;
                return invoke(obsProxy, 'hookSourceAvailablityStatusChange', {
                    sourceID: SRC_CARLIFE,
                    availability: { availability: 'A_UNAVAILABLE', availabilityReason: 0 },
                }, callTimeoutMs).catch(function () {});
            });
    }

    function acquire(cb) {
        const done = cb || function () {};
        const notify = function (result) {
            try { done(result.error || null, result.id); }
            catch (e) { log.warn('AudioManager callback error: ' + (e && e.message ? e.message : e)); }
        };
        if (activeConnId !== null) {
            const result = { error: null, id: activeConnId };
            notify(result);
            return Promise.resolve(result.id);
        }
        if (!cmdProxy || !obsProxy) {
            const result = { error: new Error('AudioManager proxies unavailable'), id: -1 };
            notify(result);
            return Promise.resolve(-1);
        }
        /* A second tap while the first route request is pending must receive
         * the same result. Returning activeConnId here used to skip its
         * callback forever, leaving the video command unsent. */
        if (acquirePromise) {
            return acquirePromise.then(function (result) {
                notify(result);
                return result.id;
            });
        }

        const operation = cleanupStale()
            .then(function () { return invoke(cmdProxy, 'getListMainConnections', {}, callTimeoutMs); })
            .then(function (res) {
                const conns = connections(res);
                for (let i = 0; i < conns.length; i++) {
                    if (conns[i] && conns[i].sourceID === SRC_CARLIFE) {
                        log.warn('CarLife source 287 already in use by connection #' + conns[i].mainConnectionID);
                    }
                }
                return invoke(obsProxy, 'hookSourceAvailablityStatusChange', {
                    sourceID: SRC_CARLIFE,
                    availability: { availability: 'A_AVAILABLE', availabilityReason: 0 },
                }, callTimeoutMs);
            })
            .then(function () {
                return invoke(cmdProxy, 'connect', { sourceID: SRC_CARLIFE, sinkID: SINK_FRONT }, callTimeoutMs);
            })
            .then(function (cres) {
                if (!cres || !isOk(cres)) {
                    throw new Error('AudioManager connect error: ' + JSON.stringify(cres));
                }
                activeConnId = cres.mainConnectionID;
                saveRoute(activeConnId);
                writeLock(true);
                log.info('AudioManager connected 287 -> 1024 as #' + activeConnId);
                return { error: null, id: activeConnId };
            })
            .catch(function (err) {
                log.warn('AudioManager acquire error: ' + (err && err.message ? err.message : err));
                return { error: err, id: -1 };
            });

        acquirePromise = operation.then(function (result) {
            acquirePromise = null;
            notify(result);
            return result;
        });
        return acquirePromise.then(function (result) { return result.id; });
    }

    function release(cb) {
        const done = cb || function () {};
        writeLock(false);
        if (activeConnId === null || !cmdProxy) {
            clearSavedRoute();
            done();
            return Promise.resolve();
        }
        const id = activeConnId;
        activeConnId = null;
        return invoke(cmdProxy, 'disconnect', { mainConnectionID: id }, callTimeoutMs)
            .catch(function () {})
            .then(function () {
                clearSavedRoute();
                if (!obsProxy) return undefined;
                return invoke(obsProxy, 'hookSourceAvailablityStatusChange', {
                    sourceID: SRC_CARLIFE,
                    availability: { availability: 'A_UNAVAILABLE', availabilityReason: 0 },
                }, callTimeoutMs).catch(function () {});
            })
            .then(function () { done(); });
    }

    return {
        setProxies: setProxies,
        acquire: acquire,
        release: release,
        isConnected: function () { return activeConnId !== null; },
        connectionId: function () { return activeConnId; },
    };
}

module.exports = {
    SRC_CARLIFE: SRC_CARLIFE,
    SINK_FRONT: SINK_FRONT,
    createCarAudio: createCarAudio,
};
