// SPDX-License-Identifier: MIT
'use strict';
// The UI app on the kit (docs/adr/0011-ui-runtime-and-renderer-link.md, docs/UI.md). main.js passes the
// kit's ctx and RenderClient class in, so everything here runs in tests with fakes.
//   - The kit's Display must not draw or hold the renderer: its setting "renderer" is set to "software"
//     (its documented switch), so the only renderer connection is ours (RenderLink).
//   - Our surface is up only while MAIN is visible, has the HMI focus (no popup over it: options,
//     Check Control warnings, calls) and the HMI's settings screen is not up, like the kit Display's
//     _shown(); otherwise SHOW off and the grab released, so the popup is never covered.
//   - Back: controller long press, tilt left at the left edge, the HMI's BTN_BACK bar button and the
//     on-screen Back buttons pop our stack; at the root the app closes MAIN (the HMI takes over).
//   - Controller: X_CCU while we hold it (the renderer's controller gate); the FrontCCU signal only
//     when the renderer has no gate (then the HMI acts on the knob as well, MGU_COMPATIBILITY §5.2).
//     Without the gate one knob press may reach both our focus and the HMI's focused bar button, so a
//     BTN_BACK / BTN_HOME click within PRESS_TWIN_MS of a FrontCCU press is ignored (U-P10: unverified).
//   - Services for the screens (ctx.app): Core link (core.sock, reconnecting), player link (player.sock),
//     pictures from Core, park gate + drive lock (packages/platform), strings, navigation helpers.
const EventEmitter = require('events');
const ui = require('../../packages/ui');
const { connectCore } = require('../../packages/core_api/core_client');
const { connectPlayer } = require('../../packages/player_client/player_client');
const { CoreLink } = require('./core_link');
const { PlayerLink } = require('./player_link');
const { createPictureSource } = require('./picture_source');
const { createDriveState } = require('./drive_state');
const { createPlatform } = require('../../packages/platform/platform_adapter');
const strings = require('./cd_strings');
const kit = require('./screen_kit');
const { createScreens } = require('./screens');
const { withCleared, save: saveSettings } = require('./settings_model');
const { createUiLog } = require('./ui_log');
const { createFullScreen } = require('./full_screen');

// Fallback only: the running version is the manifest's (ctx.spec.version, app.json). Kept equal to app.json
// by apps/cinedrive/test/app.test.js, so a release bump changes package.json, app.json and this together.
const APP_VERSION = '0.1.7';
const MAIN = 'MAIN';
const FRONT_CCU = 'de.bmw.infotainment.controlelements.FrontCCU';
const SETTINGS = 'SETTINGS';            // the kit's settings screen (tracked by the kit when the app has settings)
const PRESS_TWIN_MS = 400;              // a BTN_* click this close to a FrontCCU press is the same press
const BTN_SETTLE_MS = 150;              // a BTN_* click waits this long for a FrontCCU press that comes after it
const DEFAULT_CORE_SOCK = '/run/cinedrive/core.sock';       // ARCHITECTURE §3
const DEFAULT_PLAYER_SOCK = '/run/cinedrive/player.sock';
const VIDEO_ID = 1;

/** MAIN is up and in front: visible, with the HMI focus, the settings screen not over it. */
function mainShown(kui) {
    if (!kui || !kui.isVisible) return false;
    return !!kui.isVisible(MAIN) && (!kui.hasFocus || kui.hasFocus(MAIN) !== false) && !kui.isVisible(SETTINGS);
}

/** The push button is down in a FrontCCU state (numbers or kit/HMI enum names). */
function pressed(v) {
    const pb = v && v.frontRotaryEncoderPushButton;
    if (typeof pb === 'number') return pb === 1 || pb === 2;
    return typeof pb === 'string' && /^(1|2|DREHGEBER_(KURZ|LANG)(_GEDRUECKT)?)$/i.test(pb.trim());
}

/** Settings say first-run: no parser and no TorrServer (wizard). The TMDB key is built in (ADR-0026). */
function unconfigured(values) {
    if (!values) return false;
    return !(values.parsers && values.parsers.length) && !(values.torrservers && values.torrservers.length);
}

/**
 * @param {object} ctx the kit's ctx (ui, settings, log, spec, signals)
 * @param {{RenderClient: Function, process?: Object}} kitObjs process: the real one, only from main.js
 * @param {{link?: object, timers?: object, now?: function(): number, env?: object, core?: object,
 *   connectCore?: Function, connectPlayer?: Function, gate?: object, readFile?: Function}} [opts]
 *   tests: a fake link, fake timers, a connected core client, a fake park gate
 */
function start(ctx, kitObjs, opts) {
    opts = opts || {};
    // the kit's log, also kept as a short redacted tail in memory for «Сообщить разработчику» (ADR-0028)
    const uiLog = createUiLog(ctx.log || { info() {}, warn() {}, error() {} }, opts.now || Date.now);
    const log = uiLog.log;
    const env = opts.env || process.env;
    // 1. the kit's Display stays off the renderer (it would open a second connection and run its own focus).
    try {
        if (ctx.settings && ctx.settings.get('renderer') !== 'software') ctx.settings.set('renderer', 'software');
    } catch (e) { log.warn('renderer setting: ' + e.message); }
    if (env.MGU_RENDERER && env.MGU_RENDERER !== 'software') log.warn('MGU_RENDERER=' + env.MGU_RENDERER + ' overrides the renderer setting: the kit Display keeps its own renderer connection beside ours (ADR-0011)');
    if (ctx.display && ctx.display.gpu) log.warn('the kit Display still holds a renderer connection after renderer=software (ADR-0011)');

    const timers = opts.timers || { setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval };
    const now = opts.now || Date.now;

    // 2. services
    const app = new EventEmitter();
    app.setMaxListeners(50);
    const version = (ctx.spec && typeof ctx.spec.version === 'string' && ctx.spec.version) || APP_VERSION;
    app.version = version;
    app.log = log;
    app.uiLog = uiLog;
    app.reports = { pending: 0 };        // reports waiting in Core's offline queue (report.changed)
    app.timers = timers;
    app.now = now;
    app.settings = null;           // public settings view from Core (secrets as {set})
    app.schema = null;
    app.net = { state: 'unknown', tmdb: 'unknown' };
    app.searchHistory = [];
    app.rowCache = new Map();      // rowId -> last good page (offline display)
    app.lang = 'ru';
    app.t = strings.translator('ru');
    app.fmt = { time: strings.formatTime, size: bytes => strings.formatSize(bytes, app.lang) };
    app.pendingCount = 0;
    app.VIDEO_ID = VIDEO_ID;
    const waiters = [];
    /** Tracks a promise (tests wait for idle()); returns it. */
    app.track = p => {
        app.pendingCount++;
        const done = () => { app.pendingCount--; if (!app.pendingCount) waiters.splice(0).forEach(fn => fn()); };
        Promise.resolve(p).then(done, done);
        return p;
    };
    app.core = opts.core ? new CoreLink({ client: opts.core, log: log, timers: timers })
        : new CoreLink({ path: env.CINEDRIVE_CORE_SOCK || DEFAULT_CORE_SOCK, connect: opts.connectCore || connectCore, timers: timers, log: log, version: version });
    app.player = new PlayerLink({ path: env.CINEDRIVE_PLAYER_SOCK || DEFAULT_PLAYER_SOCK, connect: opts.connectPlayer || connectPlayer, log: log, version: version });
    app.call = (name, args, o) => app.track(app.core.call(name, args, o));

    // 3. renderer link, text, pictures, host
    const link = opts.link || new (ui.createRenderLinkClass(kitObjs.RenderClient))((ctx.spec && ctx.spec.id) || 'cinedrive', log, {});
    const text = new ui.TextEngine(ui.defaultFaces());
    let host = null;
    app.pics = createPictureSource({ core: app.core, log: log, now: now, timers: timers, readFile: opts.readFile, onReady: () => { if (host) { host.scene.dirty = true; host.invalidate(); } } });
    const images = new ui.ImageCache({ loader: app.pics.loader, log: log });
    host = new ui.UiHost({
        link: link, theme: ui.theme, text: text, images: images, log: log, timers: opts.timers, now: opts.now, extra: { app: app },
        onExit: () => { if (ctx.ui && ctx.ui.close) Promise.resolve(ctx.ui.close(MAIN)).catch(e => log.warn('close: ' + e)); }
    });
    app.host = host;
    app.images = images;
    app.link = link;
    app.full = createFullScreen(app);     // «Видео на весь экран» (ADR-0030)
    app.idle = () => new Promise(resolve => {
        const check = () => {
            if (app.pendingCount || app.pics.inflight) {
                if (app.pendingCount) waiters.push(check); else app.pics.idle().then(check);
                return;
            }
            resolve();
        };
        check();
    });
    app.toast = (msg, ms) => kit.toast(host, msg, ms);
    app.bannerText = () => {
        if (app.core.state === 'down' && app.settings) return app.t('core.lost');
        return kit.netBannerText(app, app.net);
    };

    // park gate + drive lock (ADR-0020): persisted arming goes through Core settings
    // Platform Adapter (mgu | emu by CINEDRIVE_PLATFORM): park gate signals, car audio, monotonic clock
    try { app.platform = opts.platform || createPlatform({ signals: ctx.signals, log: log, env: env }); } catch (e) { log.warn('platform: ' + (e && e.message || e)); app.platform = null; }
    // «Mode 3 is allowed» and an off Core has not saved yet, durable in the app's own data (the kit's settings
    // file): {allowed, mode, consent}. Missing, damaged or wiped (an unexpected exit) = not allowed, so an off
    // survives a UI restart whatever Core still has stored (ADR-0020 rev 4).
    const DRIVE_KEY = 'driveVideo';
    let kept = null;
    try { kept = ctx.settings && ctx.settings.get(DRIVE_KEY); } catch (e) { log.warn('drive setting: ' + (e && e.message || e)); }
    if (!kept || typeof kept !== 'object') kept = {};
    app.drive = createDriveState({
        platform: app.platform, gate: opts.gate, log: log, allowed: kept.allowed === true,
        persist: patch => app.call('settings.set', { values: patch })
    });

    // The off direction of «Воспроизведение в движении» (ADR-0020): locked here at once, also without Core;
    // the save is kept and sent again (Core back up, else a backoff) until Core took it, also after a UI restart (keepDrive).
    const MODE = 'playback.drivingMode', CONSENT = 'playback.vimConsent';
    let pendingOff = kept.mode === true || kept.consent === true ? {} : null;
    if (kept.mode === true) pendingOff[MODE] = 'pause';
    if (kept.consent === true) pendingOff[CONSENT] = { version: 0 };
    function keepDrive() {
        const v = { allowed: app.drive.allowed(), mode: !!(pendingOff && pendingOff[MODE]), consent: !!(pendingOff && pendingOff[CONSENT]) };
        if (v.allowed === kept.allowed && v.mode === kept.mode && v.consent === kept.consent) return;
        kept = v;
        try { if (ctx.settings) ctx.settings.set(DRIVE_KEY, v); } catch (e) { log.warn('drive setting: ' + (e && e.message || e)); }
    }
    let offBusy = false, offTimer = null, offTries = 0;
    function flushOff() {
        if (!pendingOff || offBusy || !app.core.up) return Promise.resolve(false);
        if (offTimer) { timers.clearTimeout(offTimer); offTimer = null; }
        const sent = pendingOff;
        offBusy = true;
        return app.call('settings.set', { values: sent }).then(r => {
            offBusy = false; offTries = 0;
            if (pendingOff !== sent) return flushOff();        // changed meanwhile
            pendingOff = null;
            keepDrive();
            const values = app.drive.accept(withCleared(r.values, r.changed));
            if (app.settings) Object.assign(app.settings, values);
            app.drive.update(values);
            app.refreshTop();
            return true;
        }, e => {
            offBusy = false;
            log.warn('driving mode off not saved yet: ' + (e && (e.code || e.message)));
            if (pendingOff && app.core.up && !offTimer) {
                offTimer = timers.setTimeout(() => { offTimer = null; flushOff(); }, Math.min(60000, 5000 * Math.pow(2, offTries++)));
                if (offTimer && offTimer.unref) offTimer.unref();
            }
            return false;
        });
    }
    /** patch: {drivingMode: 'pause'} and / or {vimConsent: {version: 0}} */
    app.driveOff = patch => {
        const local = {};
        if (patch[MODE]) local[MODE] = 'pause';
        if (patch[CONSENT]) local[CONSENT] = null;
        if (app.settings) {
            Object.assign(app.settings, local);
            if (app.settings[MODE] === 'videoForPassengers') app.settings[MODE] = 'pause';
        }
        pendingOff = Object.assign({}, pendingOff, patch);
        app.drive.switchOff(local);
        keepDrive();                                       // before Core is asked
        app.refreshTop();
        return flushOff().then(ok => { app.toast(app.t(ok ? 'settings.saved' : 'settings.drive.offPending'), ok ? undefined : 4000); return ok; });
    };
    /** The user's parked choice of «Только звук» or mode 3 replaces a mode-off not saved yet; a failed save keeps it. */
    app.driveOn = patch => {
        const held = pendingOff, mode3 = patch[MODE] === 'videoForPassengers';
        pendingOff = null;
        if (held && !mode3 && held[CONSENT]) pendingOff = { [CONSENT]: held[CONSENT] };
        if (mode3) app.drive.allowOn();
        return saveSettings(app, patch).then(ok => {
            if (!ok && held) { pendingOff = Object.assign({}, held, pendingOff); app.drive.switchOff({}); if (app.settings) app.settings = app.drive.accept(app.settings); }
            keepDrive();
            flushOff();
            return ok;
        });
    };
    /** Core values for this UI; mode 3 coming back after the user's off is corrected in Core too. */
    function fromCore(values) {
        const v = app.drive.accept(values);
        if (v !== values && !pendingOff) pendingOff = { [MODE]: 'pause' };
        return v;
    }

    // 4. screens and navigation
    const screens = createScreens(app);
    app.screens = screens;
    // ADR-0020 rev 4: no on-screen keyboard while moving, except for passengers when mode 3 is armed
    // (drive.restricted()); a keyboard asked with parkedOnly (the wizard) never opens while moving
    app.open = (name, args) => {
        if (name === 'keyboard' && (args && args.parkedOnly ? app.drive.moving() : app.drive.restricted())) { app.toast(app.t('common.movingBlocked')); return null; }
        const s = screens[name](args || {});
        // the rail section it belongs to, kept on the screen itself: still right when the section screen
        // was evicted from a full stack (deep Details -> Person -> Details chains, nav_stack maxDepth)
        if (s && !s.section && !s.fromSection) s.fromSection = kit.sectionOf({ host: host }, null);
        host.push(s); return s;
    };
    app.openSection = id => {
        const top = host.nav.top();
        const toContent = () => { const s = host.topScreen(); host.focus.toContent(s && s.initialFocus); host.invalidate(); };
        if (top && top.screen.section === id) {            // the section on screen once more: to its top
            if (top.root) top.root.walk(n => { if (n.kind === 'scroll' && n.props.direction === 'y' && n.key !== 'rail') { n.state.touched = true; ui.scrollBy(n, -n.state.scroll); } });
            host.invalidate();
            return;
        }
        // a screen opened from that section (Details from Фильмы): back to the section screen, keeping its state
        const es = host.nav.entries;
        for (let i = es.length - 1; i >= 0; i--) {
            if (!es[i].screen.section) continue;
            if (es[i].screen.section === id) { while (host.nav.depth > i + 1) host.nav.pop(); toContent(); return; }
            break;
        }
        while (host.nav.depth > 1) host.nav.pop();
        if (id !== 'home') host.push(screens.section(id));
        toContent();
    };
    // «Сообщить разработчику» (ADR-0028): the preview screen; never while moving
    app.openReport = a => {
        if (app.drive.moving()) { app.toast(app.t('common.movingBlocked')); return null; }
        const top = host.topScreen();
        return app.open('report', Object.assign({ screen: top ? top.id : '' }, a || {}));
    };
    app.refreshTop = () => { const s = host.topScreen(); if (s) host.refresh(s); };
    // a screen whose build threw: no raw exception text on screen (it is in the log and in the report's
    // detail, which Core redacts); an UNKNOWN error, so «Сообщить разработчику» beside «Назад» (the error rule)
    const hostStrings = () => { host.errorStrings = { title: app.t('ui.screenError'), back: app.t('common.back') }; };
    host.errorExtra = (screen, e, key) => kit.reportControl(host.screenCtx(), key + ':report', () => ({ kind: 'error', origin: 'diagnostics',
        error: { code: 'ui.screenError:ui_build', op: 'build', screen: String(screen && screen.id || 'unknown'), at: Date.now(), message: app.t('ui.screenError'), detail: String(e && (e.message || e.code) || e || '').replace(/\s+/g, ' ').slice(0, 200) } }));
    hostStrings();
    app.setLanguage = lang => {
        lang = lang === 'en' ? 'en' : 'ru';
        if (lang === app.lang) return;
        app.lang = lang;
        app.t = strings.translator(lang);
        hostStrings();
        host.nav.entries.forEach(e => { if (e !== host.nav.top()) e.root = null; });
        app.refreshTop();
    };

    // 5. Core state -> settings, language, wizard, drive lock
    let wizardShown = false;
    const loadSettings = () => app.call('settings.get', {}).then(r => {
        app.settings = fromCore(withCleared(r.values, 'all'));          // a full snapshot: an absent key is null
        app.setLanguage(r.values['ui.language']);
        app.drive.update(app.settings);
        flushOff();
        app.emit('settings', r.values, null);
        if (!wizardShown && unconfigured(r.values)) { wizardShown = true; app.open('wizard'); }
        else app.refreshTop();
    }, e => log.warn('settings.get: ' + (e && (e.code || e.message))));
    // net.state: Core sends one right after hello, which can arrive before this link listens (same data
    // chunk as the hello reply). So after every connect the state is also read from diag.status, unless a
    // net.state event came first (events are newer than that snapshot).
    let netEvents = 0;
    function setNet(ev) {
        const was = kit.netBannerText(app, app.net) + '|' + app.net.state;
        app.net = ev;
        if (was !== kit.netBannerText(app, ev) + '|' + ev.state) app.refreshTop();
    }
    const loadNet = () => {
        const seen = netEvents;
        return app.call('diag.status', {}).then(r => {
            const n = r && r.net;
            if (!n || netEvents !== seen) return;
            const ev = { state: n.state, tmdb: n.tmdb, since: Date.now() };
            ['cached', 'reason', 'cause', 'clockSuspect'].forEach(k => { if (n[k] !== undefined) ev[k] = n[k]; });
            setNet(ev);
        }, e => log.warn('diag.status: ' + (e && (e.code || e.message))));
    };
    // Core back: listeners first, then the screen on top is rebuilt, so a «служба не отвечает» report line
    // (kit.reportControl) and the report caps of the new hello take effect without a key press
    app.core.on('up', () => { app.pics.resetBackoff(); flushOff(); loadSettings(); loadNet(); app.emit('core', 'up'); app.refreshTop(); });
    app.core.on('down', () => { app.emit('core', 'down'); app.refreshTop(); });
    app.core.on('settings.changed', ev => {
        if (!app.settings) return;
        const values = fromCore(withCleared(ev.values, ev.keys));       // a changed key missing from values is null now
        Object.keys(values).forEach(k => { app.settings[k] = values[k]; });
        if (values['ui.language']) app.setLanguage(values['ui.language']);
        if ((ev.keys || []).indexOf('tmdb.dns') >= 0) app.pics.resetBackoff();      // pictures that failed are asked again
        app.drive.update(values);
        flushOff();
        app.emit('settings', app.settings, ev.keys || []);
    });
    // a new banner text (state, cached, reason, clock hint): redraw the screen on top
    app.core.on('net.state', ev => { netEvents++; setNet(ev); });
    app.core.on('library.changed', ev => app.emit('library', ev));
    // the offline report queue (1.2): reports sent later say so in a short toast
    app.core.on('report.changed', ev => {
        app.reports.pending = ev.pending;
        if (ev.delivered > 0) app.toast(app.t('report.delivered', { n: ev.delivered }), 3500);
        app.emit('reports', ev);
    });
    // the rail shows the sections locked while moving (ADR-0020) as such: rebuild the screen on top
    // each listener on its own: one that throws must not keep the event from the next (the player)
    app.drive.onChange((d, parked) => {
        app.listeners('drive').forEach(fn => { try { fn(d, parked); } catch (e) { log.error('drive listener: ' + (e && e.stack || e)); } });
        app.refreshTop();
    });

    // MainApp ends the app: the kit exits 200 ms after 'shutdown'. The car's route of the film sound (and the card on
    // BMW's MediaPlayer, the CarLife availability) must not outlive us: PAUSE, disconnect and the restore leave now
    // (pcm_route_mgu shutdown). The player stops writing by itself when our socket closes.
    const soundOff = () => {
        try { if (app.pcmRoute && app.pcmRoute.shutdown) app.pcmRoute.shutdown(); } catch (e) { log.warn('sound off: ' + (e && e.message || e)); }
        try { if (app.mediaAudio && app.mediaAudio.shutdown) app.mediaAudio.shutdown(); } catch (e) { log.warn('sound off: ' + (e && e.message || e)); }      // kept, unused in 0.1.7
    };
    if (ctx.app && ctx.app.on) ctx.app.on('shutdown', soundOff);
    // SIGTERM without 'shutdown': the same, then the signal does what it always did. Nothing helps against SIGKILL.
    const proc = kitObjs && kitObjs.process;
    if (proc) proc.once('SIGTERM', () => { soundOff(); timers.setTimeout(() => proc.kill(proc.pid, 'SIGTERM'), app.pcmRoute || app.mediaAudio ? 150 : 0); });

    host.attach();
    host.push(screens.home());

    const gate = () => !!(link.native && link.xready && link.xready.caps && link.xready.caps.controller);
    let lastPress = -Infinity;

    // 6. RHMI screen visibility, HMI popups, HMI buttons
    if (ctx.ui) {
        const sync = () => host.setVisible(mainShown(ctx.ui));
        if (ctx.ui.onVisible) ctx.ui.onVisible(name => { if (name === MAIN || name === SETTINGS) sync(); });
        if (ctx.ui.onFocus) ctx.ui.onFocus(name => { if (name === MAIN) sync(); });
        sync();
        if (ctx.ui.onClick) {
            const hmiButton = (name, fn) => ctx.ui.onClick(name, () => {
                if (gate()) { fn(); return; }
                const at = now();
                timers.setTimeout(() => {
                    if (Math.abs(lastPress - at) <= PRESS_TWIN_MS) { log.info(name + ' ignored: the same knob press drove our focus'); return; }
                    try { fn(); } catch (e) { log.error(name + ': ' + (e && e.stack || e)); }
                }, BTN_SETTLE_MS);
            });
            hmiButton('BTN_BACK', () => host.back('hmi-button'));
            hmiButton('BTN_HOME', () => { while (host.nav.depth > 1) host.nav.pop(); host.invalidate(); });
        }
    }

    // 7. FrontCCU signal: only without the renderer's controller gate
    if (ctx.signals && ctx.signals.watch) {
        Promise.resolve(ctx.signals.watch(FRONT_CCU, '1', {
            statusRotaryEncoderState: v => {
                if (gate()) return;
                if (pressed(v) && host.shown) lastPress = now();
                try { host.controller(v); } catch (e) { log.error('FrontCCU: ' + (e && e.stack || e)); }
            }
        })).catch(e => log.warn('FrontCCU: ' + (e && e.message || e)));
    }

    if (!opts.link) link.connect();
    if (opts.core) { loadSettings(); loadNet(); } else app.core.start();
    log.info('CINEDRIVE UI ' + version + ' started (theme ' + ui.theme.name + ')');
    return { host: host, link: link, images: images, text: text, app: app, screens: screens };
}

module.exports = { start: start, mainShown: mainShown, unconfigured: unconfigured, MAIN: MAIN, PRESS_TWIN_MS: PRESS_TWIN_MS, BTN_SETTLE_MS: BTN_SETTLE_MS, APP_VERSION: APP_VERSION, VIDEO_ID: VIDEO_ID };
