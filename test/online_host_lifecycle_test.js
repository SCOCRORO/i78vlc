'use strict';

/* A boot-time OAP start can be background-only (no RHMI application). When
 * the manager later executes the tile, the host must prepare RHMI and launch
 * the renderer before trying to open the entry state. */
const assert = require('assert');
const EventEmitter = require('events');
const Module = require('module');

let lastApp = null;
class FakeOnlineApp extends EventEmitter {
    constructor() {
        super();
        this.rhmiApplication = null;
        this.startReason = 'BOOT';
        this.appDescription = { application: { entryPoints: [{ uuid: 'entry-uuid' }] } };
        this._entry = {
            getDescription: () => ({ uuid: 'entry-uuid' }),
            init: () => Promise.resolve(),
            setAvailability: (value) => { this._availability = value; return Promise.resolve(); },
        };
        this._initializedCalls = 0;
        this._activeCalls = 0;
        lastApp = this;
    }
    start() {
        setImmediate(() => this.emit('initialized'));
        return Promise.resolve();
    }
    initialized() { this._initializedCalls++; return Promise.resolve(); }
    registerActive() { this._activeCalls++; }
    getVisibilityData() { return { reason: 'BOOT' }; }
    getEntryPoints() { return [this._entry]; }
    getLastExecutedEntryPointUuid() { return null; }
}

class FakeState extends EventEmitter {
    updateResources() { return Promise.resolve(); }
}
class FakeRhmi extends EventEmitter {
    constructor() {
        super();
        this.home = new FakeState();
        this.mapped = null;
        this.opened = null;
    }
    getByName(name) { return name === 'home' ? this.home : null; }
    mapEntryState(uuid, state) { this.mapped = { uuid: uuid, state: state }; return Promise.resolve(); }
    openEntryState(uuid) { this.opened = uuid; return Promise.resolve(); }
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'oap-sdk/src/core/OnlineApp.js') return FakeOnlineApp;
    if (request === 'oap-sdk/src/logging/logging') {
        return { getSDKLogger: () => ({ info() {}, warn() {}, error() {} }) };
    }
    return originalLoad.call(this, request, parent, isMain);
};
const hostModule = require('../apps/idrive78_player/src/online-host.js');
Module._load = originalLoad;

const rhmi = new FakeRhmi();
let readyCalls = 0;
let shownCalls = 0;
let hiddenCalls = 0;
const logs = [];
const host = hostModule.createHost({
    states: ['home'],
    log: (line) => logs.push(String(line)),
    onReady: () => { readyCalls++; return Promise.resolve(); },
    onShown: () => { shownCalls++; },
    onHidden: () => { hiddenCalls++; },
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

setTimeout(() => {
    (async () => {
        assert.ok(lastApp, 'OAP host was created');
        assert.strictEqual(lastApp._initializedCalls, 1, 'background boot still calls initialized');
        assert.strictEqual(readyCalls, 0, 'background boot must not try to build a screen without RHMI');

        lastApp.rhmiApplication = rhmi;
        await host._onEntryPointExecute('entry-uuid');
        await tick();
        assert.strictEqual(readyCalls, 1, 'tile execution lazily initializes the app screen');
        assert.strictEqual(rhmi.mapped.uuid, 'entry-uuid', 'entry point is mapped to the RHMI root');
        assert.strictEqual(lastApp._availability, 'ENABLED', 'entry point is enabled');
        assert.strictEqual(rhmi.opened, 'entry-uuid', 'entry point is opened');
        assert.ok(logs.some((line) => line.indexOf('RHMI screen ready') >= 0));
        assert.strictEqual(shownCalls, 1, 'the tile shows the app once');
        rhmi.emit('applicationStackChanged', { ROOT_APP: true });
        await tick();
        /* ROOT_APP re-shows even when the host believes it visible: a touch may have closed the layer meanwhile */
        assert.strictEqual(shownCalls, 2, 'ROOT_APP shows the app again (forced)');
        rhmi.emit('applicationStackChanged', { OTHER_APP: true });
        assert.ok(logs.some((line) => line.indexOf('applicationStackChanged keys=ROOT_APP') >= 0),
            'foreground stack transitions must be observable');
        assert.ok(logs.some((line) => line.indexOf('applicationStackChanged keys=OTHER_APP') >= 0),
            'non-root stack transitions must be observable');
        await tick();
        assert.strictEqual(hiddenCalls, 1, 'leaving the app hides it');
        lastApp.emit('changeVisibility', { visible: false });
        assert.ok(logs.some((line) => line.indexOf('changeVisibility visible=false') >= 0),
            'OAP visibility changes must be observable');
        await tick();
        /* iDrive 7 does not always report the hide: the host can still believe it is visible when the manager
         * says the app is on screen again. onShown must run anyway, or the layer never comes back. */
        lastApp.emit('changeVisibility', { visible: true });
        await tick();
        assert.strictEqual(shownCalls, 3, 'changeVisibility true shows the app again');
        await host._onEntryPointExecute('entry-uuid');
        await tick();
        assert.strictEqual(shownCalls, 4, 'every tap on the tile shows the app again, visible before or not');
        console.log('PASS  OAP background start -> foreground entry point initializes RHMI and renderer');
        console.log('PASS  a re-opened app is shown again (changeVisibility true and every tile tap)');
    })().catch((e) => {
        console.error(e);
        process.exitCode = 1;
    });
}, 10);
