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

function invoke(proxy, method, arg) {
    return new Promise(function (resolve, reject) {
        if (!proxy || typeof proxy[method] !== 'function') {
            reject(new Error('missing method ' + method));
            return;
        }
        try {
            if (proxy[method].length >= 2) {
                proxy[method](arg, function (err, res) {
                    if (err) reject(err);
                    else resolve(res);
                });
            } else {
                Promise.resolve(proxy[method](arg)).then(resolve, reject);
            }
        } catch (e) {
            reject(e);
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
    let claiming = false;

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
        return invoke(cmdProxy, 'disconnect', { mainConnectionID: saved.mainConnectionID })
            .catch(function () {})
            .then(function () {
                clearSavedRoute();
                if (!obsProxy) return undefined;
                return invoke(obsProxy, 'hookSourceAvailablityStatusChange', {
                    sourceID: SRC_CARLIFE,
                    availability: { availability: 'A_UNAVAILABLE', availabilityReason: 0 },
                }).catch(function () {});
            });
    }

    function acquire(cb) {
        const done = cb || function () {};
        if (activeConnId !== null) { done(null, activeConnId); return Promise.resolve(activeConnId); }
        if (!cmdProxy || !obsProxy) { done(null, -1); return Promise.resolve(-1); }
        if (claiming) return Promise.resolve(activeConnId);
        claiming = true;

        return cleanupStale()
            .then(function () { return invoke(cmdProxy, 'getListMainConnections', {}); })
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
                });
            })
            .then(function () {
                return invoke(cmdProxy, 'connect', { sourceID: SRC_CARLIFE, sinkID: SINK_FRONT });
            })
            .then(function (cres) {
                claiming = false;
                if (!cres || !isOk(cres)) {
                    const err = new Error('AudioManager connect error: ' + JSON.stringify(cres));
                    log.warn(err.message);
                    done(err);
                    return -1;
                }
                activeConnId = cres.mainConnectionID;
                saveRoute(activeConnId);
                writeLock(true);
                log.info('AudioManager connected 287 -> 1024 as #' + activeConnId);
                done(null, activeConnId);
                return activeConnId;
            })
            .catch(function (err) {
                claiming = false;
                log.warn('AudioManager acquire error: ' + (err && err.message ? err.message : err));
                done(err);
                return -1;
            });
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
        return invoke(cmdProxy, 'disconnect', { mainConnectionID: id })
            .catch(function () {})
            .then(function () {
                clearSavedRoute();
                if (!obsProxy) return undefined;
                return invoke(obsProxy, 'hookSourceAvailablityStatusChange', {
                    sourceID: SRC_CARLIFE,
                    availability: { availability: 'A_UNAVAILABLE', availabilityReason: 0 },
                }).catch(function () {});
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
