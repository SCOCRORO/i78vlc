'use strict';
/**
 * car_audio.js - GENIVI AudioManager speaker routing (source 287 CarLife -> sink 1024 MediaSink_Front)
 * over BMW MGU SOME/IP, with cooperative arbitration (/tmp/idrive78-287) and boot_id cleanup.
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

function createCarAudio(opts) {
    opts = opts || {};
    const cmdProxy = opts.commandControl || null;
    const obsProxy = opts.routingObserver || null;
    const dataDir = opts.dataDir || '/tmp';
    const log = opts.log || { info: function () {}, warn: function () {} };
    const stateFile = path.join(dataDir, 'audio-route.json');

    let activeConnId = null;
    let claiming = false;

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

    function cleanupStale(cb) {
        let saved = null;
        try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) {}
        if (!saved || typeof saved.mainConnectionID !== 'number' || saved.bootId !== bootId() || !cmdProxy) {
            clearSavedRoute();
            if (cb) cb();
            return;
        }
        cmdProxy.disconnect({ mainConnectionID: saved.mainConnectionID }, function () {
            clearSavedRoute();
            if (obsProxy) {
                obsProxy.hookSourceAvailablityStatusChange({
                    sourceID: SRC_CARLIFE,
                    availability: { availability: 'A_UNAVAILABLE', availabilityReason: 0 },
                }, function () { if (cb) cb(); });
            } else if (cb) cb();
        });
    }

    function acquire(cb) {
        if (activeConnId !== null) { if (cb) cb(null, activeConnId); return; }
        if (!cmdProxy || !obsProxy) { if (cb) cb(null, -1); return; }
        if (claiming) return;
        claiming = true;

        cleanupStale(function () {
            cmdProxy.getListMainConnections({}, function (err, res) {
                if (err) {
                    claiming = false;
                    log.warn('AudioManager getListMainConnections error: ' + err);
                    if (cb) cb(err);
                    return;
                }
                const conns = (res && res.listConnections) || [];
                for (let i = 0; i < conns.length; i++) {
                    if (conns[i] && conns[i].sourceID === SRC_CARLIFE) {
                        log.warn('CarLife source 287 already in use by connection #' + conns[i].mainConnectionID);
                    }
                }
                obsProxy.hookSourceAvailablityStatusChange({
                    sourceID: SRC_CARLIFE,
                    availability: { availability: 'A_AVAILABLE', availabilityReason: 0 },
                }, function () {
                    cmdProxy.connect({ sourceID: SRC_CARLIFE, sinkID: SINK_FRONT }, function (cerr, cres) {
                        claiming = false;
                        if (cerr || !cres || (cres.amError && cres.amError !== 'E_OK' && cres.amError !== 0)) {
                            const msg = cerr ? String(cerr) : ('connect error: ' + (cres && cres.amError));
                            log.warn(msg);
                            if (cb) cb(new Error(msg));
                            return;
                        }
                        activeConnId = cres.mainConnectionID;
                        saveRoute(activeConnId);
                        writeLock(true);
                        log.info('AudioManager connected 287 -> 1024 as #' + activeConnId);
                        if (cb) cb(null, activeConnId);
                    });
                });
            });
        });
    }

    function release(cb) {
        writeLock(false);
        if (activeConnId === null || !cmdProxy) {
            clearSavedRoute();
            if (cb) cb();
            return;
        }
        const id = activeConnId;
        activeConnId = null;
        cmdProxy.disconnect({ mainConnectionID: id }, function () {
            clearSavedRoute();
            if (obsProxy) {
                obsProxy.hookSourceAvailablityStatusChange({
                    sourceID: SRC_CARLIFE,
                    availability: { availability: 'A_UNAVAILABLE', availabilityReason: 0 },
                }, function () { if (cb) cb(); });
            } else if (cb) cb();
        });
    }

    return {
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
