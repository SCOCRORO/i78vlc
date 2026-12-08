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

/* The methods' inputs in the catalog's order (unit catalog, docs/bmw-mgu-research/15): a typed proxy method may take
 * them one by one, then the timeout. */
const INPUTS = {
    getListMainConnections: [],
    connect: ['sourceID', 'sinkID'],
    disconnect: ['mainConnectionID'],
    hookSourceAvailablityStatusChange: ['sourceID', 'availability'],
};

/** The native SOME/IP proxy under an oap-sdk typed proxy: callMethod(name, struct, timeoutMs), the call RNZ Cast
 *  made on the car when the route worked. */
function rawProxy(proxy) {
    if (!proxy) return null;
    if (typeof proxy.callMethod === 'function') return proxy;
    const keys = ['_someIpProxy', 'someIpProxy', '_proxy', 'proxy', '_nativeProxy'];
    for (let i = 0; i < keys.length; i++) {
        const p = proxy[keys[i]];
        if (p && typeof p.callMethod === 'function') return p;
    }
    return null;
}

/* Which call form worked, per proxy and method: 'raw', 'positional' or 'struct'. Learned on the first call of each
 * method: a form one method accepts says nothing about another's (a lone timeout may pass for an empty struct). */
const callStyle = typeof WeakMap === 'function' ? new WeakMap() : null;
let lastStyle = '';

function callOnce(proxy, method, arg, timeoutMs, style) {
    if (style === 'raw') {
        const raw = rawProxy(proxy);
        return raw.callMethod(method, arg || {}, timeoutMs);
    }
    if (style === 'positional') {
        const names = INPUTS[method] || [];
        const args = names.map(function (n) { return arg ? arg[n] : undefined; });
        args.push(timeoutMs);
        return proxy[method].apply(proxy, args);
    }
    return proxy[method](arg || {}, timeoutMs);
}

function isArgError(e) {
    return /invalid timeout|argument|expected|must be|is not a|cannot read/i.test(String(e && e.message ? e.message : e));
}

function callProxy(proxy, method, arg, timeoutMs) {
    const learned = callStyle ? (callStyle.get(proxy) || {}) : {};
    const known = learned[method];
    const styles = known ? [known] : [];
    if (!known) {
        if (rawProxy(proxy)) styles.push('raw');
        if (typeof proxy[method] === 'function') styles.push('positional', 'struct');
    }
    if (!styles.length) return Promise.reject(new Error('missing method ' + method));
    let i = 0;
    const next = function (prevErr) {
        if (i >= styles.length) return Promise.reject(prevErr);
        const style = styles[i++];
        let p;
        try { p = Promise.resolve(callOnce(proxy, method, arg, timeoutMs, style)); }
        catch (e) { p = Promise.reject(e); }
        return p.then(function (res) {
            if (callStyle) { learned[method] = style; callStyle.set(proxy, learned); }
            lastStyle = style;
            return res;
        }, function (e) {
            /* Only a call the proxy refused for its arguments is tried in the next form; an AudioManager error or
             * a timeout is the answer. */
            if (i < styles.length && isArgError(e)) return next(e);
            throw e;
        });
    };
    return next(null);
}

function invoke(proxy, method, arg, timeoutMs) {
    timeoutMs = timeoutMs || DEFAULT_CALL_TIMEOUT_MS;
    return new Promise(function (resolve, reject) {
        if (!proxy || (typeof proxy[method] !== 'function' && !rawProxy(proxy))) {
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
            callProxy(proxy, method, arg, timeoutMs).then(function (res) { finish(null, res); }, finish);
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
    /* A release still on the wire (disconnect, then 287 A_UNAVAILABLE). The next play's acquire waits for it:
     * otherwise its A_UNAVAILABLE could land after the new A_AVAILABLE + connect, marking the source unavailable
     * under the new connection. */
    let releasePromise = null;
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

        const operation = (releasePromise || Promise.resolve())
            .then(cleanupStale)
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
        const op = invoke(cmdProxy, 'disconnect', { mainConnectionID: id }, callTimeoutMs)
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
        releasePromise = op;
        op.then(function () { if (releasePromise === op) releasePromise = null; });
        return op;
    }

    return {
        setProxies: setProxies,
        acquire: acquire,
        release: release,
        isConnected: function () { return activeConnId !== null; },
        /* For the LOG panel: how the AudioManager proxies can be called, and the form that worked. */
        describe: function () {
            const d = function (p, m) {
                if (!p) return 'none';
                return (rawProxy(p) ? 'raw' : 'noraw') + '/' + (typeof p[m] === 'function' ? 'typed(' + p[m].length + ')' : 'notyped');
            };
            return 'cmd=' + d(cmdProxy, 'connect') + ' obs=' + d(obsProxy, 'hookSourceAvailablityStatusChange') +
                (lastStyle ? ' call=' + lastStyle : '');
        },
        connectionId: function () { return activeConnId; },
    };
}

module.exports = {
    SRC_CARLIFE: SRC_CARLIFE,
    SINK_FRONT: SINK_FRONT,
    createCarAudio: createCarAudio,
};
