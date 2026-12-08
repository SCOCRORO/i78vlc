'use strict';
/*
 * The OnlineApp host of our OAP apps, one for iDrive 7 and iDrive 8 (Node 8): the lifecycle of
 * robertnisipeanu/mgu-store's Store (apps/robertn_store/src/store.js, class Store), proven on both HMIs.
 * The unit's oap-sdk (24.x on iDrive 7, 50.x on iDrive 8; the deploy tool links it in from a stock app,
 * scripts/oap-tools/make_source_pkg.js) builds the RHMI application from rhmiData/ for the HMI it runs on;
 * the host takes it from there:
 *
 *   createHost({                     // module.exports.createHost of this file

 *       states: ['home', ...],       // the app's RHMI host states by name, the entry state first
 *       log: (text) => {},           // optional, else the SDK logger
 *       onReady(rhmiApp, hosts) {},  // hosts = { home: <state>, ... }; may return a promise
 *       onShown() {},                // optional: the app went from hidden to visible
 *       onHidden() {},               // optional: the app went from visible to hidden (below)
 *       onShutdown(reason) {},       // optional, may return a promise: then the bundles go and the process exits
 *       alwaysActive: false,         // optional: ACTIVE at every start, a start for no screen too (a recorder)
 *   });
 *
 * OnlineApp 'initialized' (start() is done):
 *   - no rhmiApplication (a background start reason): initialized() only, onReady is never called
 *   - else: every host state by name (one missing = the start fails) and its updateResources(), onReady, the
 *     entry point the manager hands over (application.json entryPoints: the manager inserts the tile) - init,
 *     mapEntryState(uuid, first state), text + icon, ENABLED -, registerActive() on a foreground start (tile,
 *     bookmark, voice, ...), initialized(), visible on a foreground start, then the entry point the app was
 *     started with is opened.
 * 'entryPointExecute' (tile tap while running): visible, openEntryState(uuid).
 * Visible / hidden (the Store's _setVisible): visible on a foreground start, every entryPointExecute, a host state
 * shown, an applicationStackChanged with ROOT_APP and changeVisibility true; hidden on changeVisibility false and on an
 * applicationStackChanged without ROOT_APP once the app was on screen. Each change is reported to the SDK
 * (registerActive + registerHmiVisible / unregisterHmiVisible + registerInactive; iDrive 7 only, see _setVisible);
 * hidden calls onHidden.
 * 'shutdown' (the manager stops the app): onShutdown(reason), destroyBundles(), process.exit(0).
 * Requires only oap-sdk names every donor resolves (mgu-app.json "sdk").
 */
const util = require('util');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');

// start reasons that put the app on screen (the Store's _startedForeground)
const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK', 'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];
const errText = (e) => String((e && e.message) || e);
const isTrue = (raw) => raw === true || raw === 'true' || raw === 1 || raw === '1';

class Host extends OnlineApp {
    constructor(opts) {
        super();
        const logger = logging.getSDKLogger();
        this._opts = opts;
        this._say = opts.log || ((text) => logger.info(text));
        this._hosts = {};
        this._shutdownPromise = null;
        this._visible = false;
        this._sawForeground = false;
        this._screenReady = false;
        this._screenPromise = null;
        this._boundRhmi = null;
        this.on('initialized', () => this._appInitialized().catch((e) => this._say(`host: start failed: ${errText(e)}`)));
        this.on('entryPointExecute', (uuid) => this._onEntryPointExecute(uuid));
        this.on('changeVisibility', (data) => {
            this._say(`host: changeVisibility visible=${String(data && data.visible)}`);
            /* visible=true is the manager saying the app is on screen again. It must reach onShown even when the
             * host never saw the hide (iDrive 7 does not always send changeVisibility false), otherwise the layer
             * stays off screen and a tap on the tile looks like it does nothing. */
            if (data && data.visible === true) this._shown(true);
            else if (data && data.visible === false) this._setVisible(false);
        });
        this.on('shutdown', (reason) => this._handleShutdown(reason));
        this.on('error', (e) => this._say(`host: OnlineApp error: ${errText(e)}`));
    }

    _appInitialized() {
        const rhmi = this.rhmiApplication;
        if (!rhmi) {
            this._say('host: no RhmiApplication for this start reason; initialized without a screen');
            // ACTIVE before initialized(), as on a foreground start: iDrive 7's manager stops an app that is not
            if (this._opts.alwaysActive) this.registerActive();
            return this.initialized();
        }
        const foreground = this._startedForeground();
        return this._prepareScreen()
            .then(() => {
                // ACTIVE before initialized(): iDrive 7's SDK reports the status set by then
                if (foreground || this._opts.alwaysActive) this.registerActive();
                return this.initialized();
            })
            .then(() => {
                this._say(`host: initialized (${foreground ? 'foreground' : 'background'} start)`);
                if (foreground) this._shown();
                const uuid = this.getLastExecutedEntryPointUuid && this.getLastExecutedEntryPointUuid();
                return uuid ? this._onEntryPointExecute(uuid) : undefined;
            });
    }

    /* A background OAP start has no RHMI application, so the first
     * initialized event cannot build the screen or start the renderer. The
     * manager can later deliver entryPointExecute when the user opens the
     * app. Prepare the screen lazily at that point. */
    _prepareScreen() {
        if (this._screenReady) return Promise.resolve(this._hosts);
        if (this._screenPromise) return this._screenPromise;
        const rhmi = this.rhmiApplication;
        if (!rhmi) return Promise.reject(new Error('no RhmiApplication while preparing screen'));
        const states = this._opts.states;

        if (this._boundRhmi !== rhmi) {
            this._boundRhmi = rhmi;
            rhmi.on('applicationStackChanged', (stack) => {
                const keys = stack && typeof stack === 'object' ? Object.keys(stack) : [];
                this._say(`host: applicationStackChanged keys=${keys.join(',') || '(empty)'}`);
                if (!keys.length) return;
                /* ROOT_APP: the HMI shows this app. Forced, so onShown runs even when the host already
                 * believed it visible - the layer may have been closed by a touch in the meantime. */
                if (Object.prototype.hasOwnProperty.call(stack, 'ROOT_APP')) this._shown(true);
                else if (this._sawForeground) this._setVisible(false);
            });
        }

        this._screenPromise = Promise.resolve()
            .then(() => {
                states.forEach((name) => {
                    if (!this._hosts[name]) {
                        this._hosts[name] = rhmi.getByName(name);
                        if (!this._hosts[name]) throw new Error(`uiDescription has no ${name}`);
                        this._hosts[name].on('visible', (ev) => { if (isTrue(ev && ev.visible)) this._shown(true); });
                    }
                });
                return Promise.all(states.map((name) => this._hosts[name].updateResources()));
            })
            .then(() => this._opts.onReady(rhmi, this._hosts))
            .then(() => this._registerEntryPoint(this._hosts[states[0]]))
            .then(() => {
                this._screenReady = true;
                this._say('host: RHMI screen ready');
                return this._hosts;
            })
            .catch((e) => {
                this._screenPromise = null;
                throw e;
            });
        return this._screenPromise;
    }

    _startedForeground() {
        const data = this.getVisibilityData && this.getVisibilityData();
        return FOREGROUND_REASONS.indexOf((data && data.reason) || this.startReason) >= 0;
    }

    /* The manager inserts the public tile from application.json and hands it to the app at start. Without it
     * the app still starts (the tile then does nothing); the Store fails its start instead. */
    _registerEntryPoint(root) {
        const descriptions = (this.appDescription && this.appDescription.application.entryPoints) || [];
        const ours = this.getEntryPoints().find((ep) => descriptions.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours) {
            this._say('host: no entry point handed over by the manager');
            return Promise.resolve();
        }
        const d = ours.getDescription();
        return ours.init()
            .then(() => this.rhmiApplication.mapEntryState(d.uuid, root))
            .then(() => ours.setAvailability('ENABLED'))
            .then(() => this._say(`host: entry point ${d.uuid} ENABLED`));
    }

    _onEntryPointExecute(uuid) {
        if (this._shutdownPromise || !uuid) return Promise.resolve();
        return this._prepareScreen()
            .then(() => {
                /* Every tap on the tile re-shows the screen: the app's layer may have been closed by the HMI
                 * meanwhile while the host still considers itself visible. */
                this._shown(true);
                return this.rhmiApplication.openEntryState(uuid);
            })
            .catch((e) => this._say(`host: openEntryState failed: ${errText(e)}`));
    }

    _shown(force) {
        this._sawForeground = true;
        this._setVisible(true, force);
    }

    /* The Store's _setVisible: iDrive 7's OnlineApp has _initialized + _appStatusService (iDrive 8's: isInitialized +
     * appStatusService, so nothing is reported there - the Store's behaviour, proven on both). force: onShown runs
     * even when the host already believed it was visible (a re-shown screen must redraw its layer). */
    _setVisible(visible, force) {
        if (this._shutdownPromise || (!force && this._visible === visible)) return;
        const changed = this._visible !== visible;
        this._visible = visible;
        this._say(`host: screen ${visible ? 'visible' : 'hidden'}`);
        if (visible && (changed || force) && this._opts.onShown) {
            Promise.resolve().then(this._opts.onShown).catch((e) => this._say(`host: onShown failed: ${errText(e)}`));
        }
        if (!visible && changed && this._opts.onHidden) {
            Promise.resolve().then(this._opts.onHidden).catch((e) => this._say(`host: onHidden failed: ${errText(e)}`));
        }
        if (!changed || !this._initialized || !this._appStatusService) return;
        const reports = visible ?
            [this.registerActive(), this.registerHmiVisible()] :
            [this.unregisterHmiVisible(), this.registerInactive()];
        reports.forEach((report) => Promise.resolve(report)
            .catch((e) => this._say(`host: app status report failed: ${errText(e)}`)));
    }

    _handleShutdown(reason) {
        if (this._shutdownPromise) return this._shutdownPromise;
        this._say(`host: shutting down (${util.inspect(reason, { depth: 2 })})`);
        this._shutdownPromise = Promise.resolve()
            .then(() => (this._opts.onShutdown ? this._opts.onShutdown(reason) : undefined))
            .catch((e) => this._say(`host: onShutdown failed: ${errText(e)}`))
            .then(() => this.destroyBundles())
            .catch((e) => this._say(`host: destroyBundles: ${errText(e)}`))
            .then(() => process.exit(0));
        return this._shutdownPromise;
    }
}

/** Starts the app's OnlineApp; a failed start is logged and the process stays (the manager stops or restarts it). */
function createHost(opts) {
    if (!opts || !Array.isArray(opts.states) || !opts.states.length || typeof opts.onReady !== 'function') {
        throw new Error('createHost: states (host state names, entry state first) and onReady are required');
    }
    const host = new Host(opts);
    host.start().catch((e) => host._say(`host: OnlineApp start failed: ${errText(e)}`));
    return host;
}

module.exports = { createHost };
