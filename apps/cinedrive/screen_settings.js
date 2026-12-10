// SPDX-License-Identifier: MIT
'use strict';
// Settings, two columns: categories left, the category's rows right (docs/CORE_API.md §4).
//   Профиль и язык · TMDB · Парсеры · TorrServer · Видеоплеер (incl. «Воспроизведение в движении»,
//   ADR-0020) · Сеть · Кэш · Диагностика · О программе.
// Values come from Core (secrets only as "задан"/"не задано"); every change is a settings.set. Text values
// open the on-screen keyboard. Not available while moving (ADR-0020), except for passengers when mode 3 is
// armed with a valid agreement (ADR-0020 rev 4, drive.restricted()); otherwise, if the car starts moving while
// it is open, changes, «Проверить» and Diagnostics are refused with a note (the categories still switch, so
// «Пауза» stays reachable). An open dialog («Только звук» warning) closes in any mode:
// switching a mode on (and the agreement) stays parked-only. The off direction of «Воспроизведение в
// движении» («Пауза», revoking the agreement) always works, also while moving (ADR-0020).
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const SM = require('./settings_model');

const CATS = ['profile', 'tmdb', 'parsers', 'torrserver', 'player', 'network', 'cache', 'diag', 'about'];

function settingsScreen(app, args) {
    // key: TMDB key status from diag.status (ADR-0026): {source: builtin|user|none, error?}; null until read
    const m = { cat: (args && args.cat) || 'profile', tests: {}, dialog: null, key: null, dns: null };
    const scr = { id: 'settings', section: 'settings', initialFocus: 'set:cat:' + m.cat, model: m };
    const v = key => SM.value(app, key);
    const refresh = () => app.host.refresh(scr);
    function loadKey() {
        if (!app.core.up) return;
        app.call('diag.status', {}).then(r => {
            const s = (r && r.settings) || {};
            m.dns = (r && r.net && r.net.tmdbDns) || null;
            m.key = { source: s.tmdbKeySource || (s.tmdbKey ? 'user' : 'none'), error: s.tmdbKeyError || null };
            refresh();
        }, () => {});
    }
    const onSettings = () => { loadKey(); refresh(); };
    app.on('settings', onSettings);
    const onDrive = () => { if (app.drive.moving() && m.dialog) closeDialog(); else refresh(); };
    app.on('drive', onDrive);
    scr.onPop = () => { app.removeListener('settings', onSettings); app.removeListener('drive', onDrive); };
    scr.onShow = () => {
        if (!app.settings && app.core.up) app.call('settings.get', {}).then(r => { app.settings = app.drive.accept(r.values); refresh(); }, () => {});
        loadKey();
    };
    scr.onBack = () => { if (m.dialog) { closeDialog(); return true; } return false; };
    /** The «Только звук» warning closes: focus goes back to the row it was opened from. */
    function closeDialog() { m.dialog = null; refresh(); app.host.focus.focus('set:drive:audioOnly', 'close'); }

    function guard(fn) {
        return function () {
            if (app.drive.restricted()) { app.toast(app.t('common.movingBlocked')); return; }
            return fn.apply(null, arguments);
        };
    }
    const set = (patch, o) => SM.save(app, patch, o).then(ok => { refresh(); return ok; });
    function keyboard(title, value, mode, onDone, maxLength) {
        app.open('keyboard', { title: title, value: value || '', mode: mode, maxLength: maxLength || 2048, onDone: onDone });
    }
    function test(kind, entryId) {
        const k = kind + ':' + (entryId || '');
        m.tests[k] = { text: app.t('settings.test.running'), ok: null };
        refresh();
        SM.runTestResult(app, kind, entryId).then(r => { r.at = Date.now(); m.tests[k] = r; if (kind === 'tmdb') loadKey(); refresh(); });
    }
    function onOff(b) { return app.t(b ? 'common.on' : 'common.off'); }

    /* ---------- panes ---------- */
    function profile(ctx, p) {
        p.add(kit.choiceRow(ctx, 'set:lang', app.t('settings.language'), app.t('settings.lang.' + v('ui.language')), guard(() => set({ 'ui.language': SM.cycle('ui.language', v('ui.language')) }))));
        p.add(kit.choiceRow(ctx, 'set:tmdbLang', app.t('settings.tmdbLanguage'), v('tmdb.language'), guard(() => set({ 'tmdb.language': SM.cycle('tmdb.language', v('tmdb.language')) }))));
    }
    function tmdb(ctx, p) {
        // ADR-0026: the TMDB key is built into the service package; nothing to type here. The note follows
        // the real source (diag.status); before it is read, a release build's normal case (built in).
        const ks = m.key || { source: 'builtin', error: null };
        const hint = ks.error && ks.source !== 'builtin' ? 'settings.tmdbKeyDamaged'
            : ks.source === 'user' ? 'settings.tmdbUserKeyHint' : ks.source === 'none' ? 'settings.tmdbNoKeyHint' : 'settings.tmdbBuiltinHint';
        p.add(kit.para(ctx, 'set:tmdb:hint', app.t(hint), { width: paneW(ctx), color: hint === 'settings.tmdbBuiltinHint' ? undefined : ctx.theme.colors.warning }));
        // a key stored by 0.1.0 (no longer typed anywhere): visible and removable, never shown
        const stored = v('tmdb.key');
        if (stored && stored.set) p.add(kit.choiceRow(ctx, 'set:tmdb:clearKey', app.t('settings.tmdbClearStored'), app.t('common.set'), guard(() => set({ 'tmdb.key': '' }))));
        p.add(testRow(ctx, 'tmdb', null));
        const tl = testLine(ctx, 'tmdb', null, paneW(ctx));
        if (tl) p.add(tl);
        // ADR-0031: who is asked for the addresses of the TMDB hosts. Only the user switches it.
        const on = v('tmdb.dns') === 'quad9';
        p.add(kit.choiceRow(ctx, 'set:tmdb:dns', app.t('settings.tmdbDns'), onOff(on), guard(() => set({ 'tmdb.dns': on ? 'auto' : 'quad9' }).then(() => { delete m.tests['tmdb:']; refresh(); }))));
        p.add(kit.para(ctx, 'set:tmdb:dnsHint', app.t('settings.tmdbDnsHint'), { width: paneW(ctx), style: ctx.theme.type.secondary }));
        if (on && m.dns && m.dns.cause) p.add(kit.para(ctx, 'set:tmdb:dnsFail', SM.dnsText(app, m.dns), { width: paneW(ctx), style: ctx.theme.type.secondary, color: ctx.theme.colors.warning }));
    }
    function testRow(ctx, kind, entryId) {
        const t = ctx.theme, k = kind + ':' + (entryId || '');
        const r = ui.Row({ key: 'set:test:' + k, gap: t.space(2), align: 'center' })
            .add(ui.Button({ key: 'set:testbtn:' + k, label: app.t('common.test'), variant: 'secondary', onPress: guard(() => test(kind, entryId)) }, t));
        // the failure of the last «Проверить», else what Core last saw (net.state)
        const last = m.tests[k], n = last ? (last.ok === false ? { reason: last.status, cause: last.cause } : {}) : app.net.tmdb === 'offline' ? app.net : {};
        if (kind === 'tmdb' && SM.dnsMayHelp(app, n.reason, n.cause)) r.add(ui.Button({ key: 'set:tmdb:tryDns', label: app.t('dns.try'), variant: 'primary', onPress: () => SM.tryOtherDns(app).then(ok => { if (ok) test('tmdb', null); }) }, t));
        return r;
    }
    /**
     * The result of «Проверить» on its own line under the row, the full width of the box, wrapped to two
     * lines (it was cut at the pane's right edge on the car beside four buttons). null before a test.
     */
    function testLine(ctx, kind, entryId, width) {
        const t = ctx.theme, k = kind + ':' + (entryId || ''), r = m.tests[k];
        if (!r) return null;
        const line = ui.Text({ key: 'set:testres:' + k, text: r.text, style: t.type.secondary, color: r.ok === true ? t.colors.success : r.ok === false ? t.colors.warning : t.colors.textDim, maxLines: 2, width: width });
        if (r.ok !== false) return line;
        // a failed «Проверить»: «Сообщить разработчику» under its result (ADR-0028); not while moving
        const rb = kit.reportButton(ctx, 'set:report:' + k, () => ({ kind: 'error', origin: 'settings', error: {
            code: 'settings.test:' + (r.status || 'failed'), cause: r.cause || undefined, op: 'settings.test:' + kind, screen: 'settings', at: r.at, message: r.text } }));
        if (!rb) return line;
        rb.props.alignSelf = 'start';
        return ui.Column({ key: 'set:testbox:' + k, gap: t.space(1), align: 'stretch' }).add(line, rb);
    }
    function moveParser(list, i, d) {
        const a = list.map(SM.writable), j = i + d;
        if (j < 0 || j >= a.length) return;
        const tmp = a[i]; a[i] = a[j]; a[j] = tmp;
        a.forEach((x, n) => { x.priority = n; });
        set({ parsers: a });
    }
    function parsers(ctx, p) {
        const t = ctx.theme, list = (v('parsers') || []).slice().sort((a, b) => a.priority - b.priority);
        if (!list.length) p.add(kit.para(ctx, 'set:parsers:empty', app.t('settings.parsers.empty'), { width: paneW(ctx) }));
        list.forEach((it, i) => {
            const box = ui.Column({ key: 'set:p' + i, gap: t.space(1), align: 'stretch', background: t.colors.surface, radius: t.radius.md, padding: t.space(1.5) });
            box.add(kit.choiceRow(ctx, 'set:p' + i + ':edit', (it.name || it.type) + ' · ' + it.type + ' · ' + SM.hostOf(it.url), onOff(it.enabled), guard(() => app.open('editParser', { item: it }))));
            const r = ui.Row({ key: 'set:p' + i + ':btns', gap: t.space(1.5), align: 'center', focusScope: 'set:p' + i + ':btns' });
            r.add(ui.Button({ key: 'set:p' + i + ':toggle', label: app.t(it.enabled ? 'common.off' : 'common.on'), variant: 'secondary', onPress: guard(() => set({ parsers: list.map(x => (x.entryId === it.entryId ? Object.assign(SM.writable(x), { enabled: !x.enabled }) : SM.writable(x))) })) }, t));
            r.add(kit.button(ctx, { key: 'set:p' + i + ':up', label: app.t('settings.parser.up'), disabled: i === 0, onPress: guard(() => moveParser(list, i, -1)) }));
            r.add(kit.button(ctx, { key: 'set:p' + i + ':down', label: app.t('settings.parser.down'), disabled: i === list.length - 1, onPress: guard(() => moveParser(list, i, 1)) }));
            r.add(testRow(ctx, 'parser', it.entryId));
            box.add(r);
            const tl = testLine(ctx, 'parser', it.entryId, paneW(ctx) - 2 * t.space(1.5));
            if (tl) box.add(tl);
            p.add(box);
        });
        if (list.length < 8) p.add(ui.Button({ key: 'set:parsers:add', label: app.t('settings.parsers.add'), variant: 'primary', alignSelf: 'start', onPress: guard(() => app.open('editParser', { item: null })) }, t));
        else p.add(kit.para(ctx, 'set:parsers:max', app.t('settings.parsers.max')));
        p.add(kit.choiceRow(ctx, 'set:ptimeout', app.t('settings.parserTimeout', { n: v('parser.timeoutS') }), '', guard(() => set({ 'parser.timeoutS': SM.cycle('parser.timeoutS', v('parser.timeoutS')) }))));
    }
    function torrserver(ctx, p) {
        const t = ctx.theme, list = v('torrservers') || [];
        if (!list.length) p.add(kit.para(ctx, 'set:ts:empty', app.t('settings.ts.empty'), { width: paneW(ctx) }));
        list.forEach((it, i) => {
            const box = ui.Column({ key: 'set:t' + i, gap: t.space(1), align: 'stretch', background: t.colors.surface, radius: t.radius.md, padding: t.space(1.5) });
            box.add(kit.choiceRow(ctx, 'set:t' + i + ':edit', (it.name || 'TorrServer') + ' · ' + SM.hostOf(it.url), it.primary ? app.t('settings.ts.primary') : '', guard(() => app.open('editTs', { item: it }))));
            const r = ui.Row({ key: 'set:t' + i + ':btns', gap: t.space(1.5), align: 'center', focusScope: 'set:t' + i + ':btns' });
            if (!it.primary) r.add(ui.Button({ key: 'set:t' + i + ':primary', label: app.t('settings.ts.makePrimary'), variant: 'secondary', onPress: guard(() => set({ torrservers: list.map(x => Object.assign(SM.writable(x), { primary: x.entryId === it.entryId })) })) }, t));
            r.add(testRow(ctx, 'torrserver', it.entryId));
            box.add(r);
            const tl = testLine(ctx, 'torrserver', it.entryId, paneW(ctx) - 2 * t.space(1.5));
            if (tl) box.add(tl);
            p.add(box);
        });
        if (list.length < 4) p.add(ui.Button({ key: 'set:ts:add', label: app.t('settings.ts.add'), variant: 'primary', alignSelf: 'start', onPress: guard(() => app.open('editTs', { item: null })) }, t));
        p.add(kit.choiceRow(ctx, 'set:ts:db', app.t('settings.ts.saveToDb'), onOff(v('torrserver.saveToDb')), guard(() => set({ 'torrserver.saveToDb': !v('torrserver.saveToDb') }))));
        p.add(kit.choiceRow(ctx, 'set:ts:keyed', app.t('settings.ts.keyedConsent'), onOff(v('torrserver.keyedLinkConsent')), guard(() => set({ 'torrserver.keyedLinkConsent': !v('torrserver.keyedLinkConsent') }))));
        // ADR-0034: an https TorrServer whose film stops every few seconds; the next film uses it
        p.add(kit.choiceRow(ctx, 'set:ts:tls12', app.t('settings.ts.tls12'), onOff(v('torrserver.tls12')), guard(() => set({ 'torrserver.tls12': !v('torrserver.tls12') }))));
        p.add(kit.para(ctx, 'set:ts:tls12Hint', app.t('settings.ts.tls12Hint'), { width: paneW(ctx), style: ctx.theme.type.secondary }));
    }
    function setMode(mode) {
        // off first and always, even when this UI already shows «Пауза» (a mode-3 save may still be on its way)
        if (mode === 'pause') { app.driveOff({ 'playback.drivingMode': 'pause' }).then(refresh); return; }
        if (mode === v('playback.drivingMode')) return;
        if (!app.drive.parked()) { app.toast(app.t('settings.drive.parkedOnly'), 3500); return; }
        if (mode === 'audioOnly') { m.dialog = 'audioWarn'; refresh(); return; }
        app.open('consent', { onAccept: () => app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' }).then(refresh) });
    }
    scr.setMode = setMode;
    function player(ctx, p) {
        const t = ctx.theme;
        p.add(kit.choiceRow(ctx, 'set:pl:resume', app.t('settings.player.resume'), onOff(v('player.resume')), guard(() => set({ 'player.resume': !v('player.resume') }))));
        p.add(kit.choiceRow(ctx, 'set:pl:autoNext', app.t('settings.player.autoNext'), onOff(v('player.autoNext')), guard(() => set({ 'player.autoNext': !v('player.autoNext') }))));
        p.add(kit.choiceRow(ctx, 'set:pl:seek', app.t('settings.player.seekStep', { n: v('player.seekStepS') }), '', guard(() => set({ 'player.seekStepS': SM.cycle('player.seekStepS', v('player.seekStepS')) }))));
        // «Язык озвучки»: auto is the interface's language; the order of sources and the player's track follow it
        const uiLang = v('ui.language') === 'en' ? 'en' : 'ru', voices = uiLang === 'en' ? ['en', 'ru', 'any', 'original'] : ['ru', 'any', 'original'], voice = v('player.audioLang') === 'auto' ? uiLang : v('player.audioLang');
        p.add(kit.choiceRow(ctx, 'set:pl:alang', app.t('settings.player.audioLang'), app.t('settings.audioLang.' + voice), guard(() => set({ 'player.audioLang': voices[(voices.indexOf(voice) + 1) % voices.length] }))));
        p.add(kit.choiceRow(ctx, 'set:pl:res', app.t('settings.player.maxRes', { v: v('player.maxResolution') }), '', guard(() => set({ 'player.maxResolution': SM.cycle('player.maxResolution', v('player.maxResolution')) }))));
        p.add(kit.choiceRow(ctx, 'set:pl:hevc', app.t('settings.player.allowHevc'), onOff(v('player.allowHevc')), guard(() => set({ 'player.allowHevc': !v('player.allowHevc') }))));
        const full = !!app.settings && app.settings['player.fullScreen'] === true;       // an older Core without the key: off
        p.add(kit.choiceRow(ctx, 'set:pl:full', app.t('settings.player.fullScreen'), onOff(full), guard(() => set({ 'player.fullScreen': !full }))));
        // experimental, off: title and poster on the car's media display (docs/PLAYER.md §4.3); an older Core without the key: off
        const carInfo = !!app.settings && app.settings['player.carInfo'] === true;
        p.add(kit.choiceRow(ctx, 'set:pl:carInfo', app.t('settings.player.carInfo'), onOff(carInfo), guard(() => set({ 'player.carInfo': !carInfo }))));
        // «Воспроизведение в движении» (ADR-0020)
        p.add(ui.Text({ key: 'set:drive:title', text: app.t('settings.drive.title'), style: t.type.secondaryStrong, color: t.colors.text }));
        const mode = v('playback.drivingMode');
        [['pause', 'settings.drive.pauseHint'], ['audioOnly', 'settings.drive.audioHint'], ['videoForPassengers', 'settings.drive.vimHint']].forEach(x => {
            const on = mode === x[0];
            const b = ui.Button({ key: 'set:drive:' + x[0], variant: on ? 'primary' : 'secondary', radius: t.radius.md, direction: 'column', align: 'start', justify: 'center', padding: [t.space(1), t.space(3)], gap: 2, onPress: x[0] === 'pause' ? () => setMode('pause') : guard(() => setMode(x[0])) }, t);
            // a drawn radio mark (ring / ring with dot), not the «○» glyph that read like a Latin «O»
            b.add(ui.Row({ key: 'set:drive:' + x[0] + ':head', gap: t.space(2), align: 'center' }).add(
                kit.radio(ctx, 'set:drive:' + x[0] + ':radio', on, on ? t.colors.bg : t.colors.textDim),
                ui.Text({ key: 'set:drive:' + x[0] + ':l', text: app.t('settings.drive.' + x[0]), style: t.type.body, color: on ? t.colors.bg : t.colors.text })));
            b.add(ui.Text({ key: 'set:drive:' + x[0] + ':h', text: app.t(x[1]), style: t.type.secondary, color: on ? t.colors.bg : t.colors.textDim }));
            p.add(b);
        });
        if (mode === 'videoForPassengers') {
            const ls = app.drive.lockState();
            p.add(ui.Text({ key: 'set:drive:armed', text: app.t(ls.armed ? 'settings.drive.armed' : 'settings.drive.notArmed'), style: t.type.secondary, color: ls.armed ? t.colors.success : t.colors.warning }));
        }
        const consent = v('playback.vimConsent');
        if (consent && consent.version) p.add(kit.choiceRow(ctx, 'set:drive:revoke', app.t('settings.drive.revoke'), app.t('consent.version', { v: consent.version }), () => {
            app.driveOff({ 'playback.vimConsent': { version: 0 } }).then(refresh);
            app.host.focus.focus('set:drive:pause', 'press');        // this row goes with the agreement
        }));
        if (!app.drive.parked()) p.add(ui.Text({ key: 'set:drive:parked', text: app.t('settings.drive.parkedOnly'), style: t.type.secondary, color: t.colors.warning }));
    }
    function network(ctx, p) {
        p.add(kit.choiceRow(ctx, 'set:net:state', app.t('settings.network.state', { v: app.t('settings.net.' + (app.net.state || 'unknown')) }), 'TMDB: ' + app.t('settings.net.' + (app.net.tmdb || 'unknown')), () => {}));
        // contract 1.1: why it is offline (DNS / TLS / ...), the low-level code and what to check
        const why = kit.netBannerText(app, app.net);
        if (why) {
            const n = app.net, extra = [];
            if (n.cause && /^[A-Z0-9_]{1,40}$/.test(n.cause)) extra.push(app.t('settings.test.code', { c: n.cause }));
            if (n.reason === 'dns') extra.push(app.t('net.dnsHint'));
            p.add(kit.para(ctx, 'set:net:why', why + (extra.length ? ' · ' + extra.join(' · ') : ''), { width: paneW(ctx), color: ctx.theme.colors.warning, style: ctx.theme.type.secondary, maxLines: 2 }));
        }
        p.add(kit.choiceRow(ctx, 'set:net:timeout', app.t('settings.parserTimeout', { n: v('parser.timeoutS') }), '', guard(() => set({ 'parser.timeoutS': SM.cycle('parser.timeoutS', v('parser.timeoutS')) }))));
    }
    function cache(ctx, p) {
        p.add(kit.choiceRow(ctx, 'set:cache:max', app.t('settings.cache.max', { n: v('cache.maxMB') }), '', guard(() => set({ 'cache.maxMB': SM.cycle('cache.maxMB', v('cache.maxMB')) }))));
        [['tmdb', 'settings.cache.clearTmdb'], ['images', 'settings.cache.clearImages'], ['all', 'settings.cache.clearAll']].forEach(x => {
            p.add(kit.choiceRow(ctx, 'set:cache:' + x[0], app.t(x[1]), '', guard(() => app.call('cache.clear', { what: x[0] }).then(r => app.toast(app.t('settings.cache.cleared', { v: app.fmt.size(r.freedBytes) })), e => app.toast(kit.errorText(app, e))))));
        });
    }
    function diag(ctx, p) { p.add(kit.choiceRow(ctx, 'set:diag:open', app.t('settings.diag.open'), '', guard(() => app.open('diag')))); }
    function about(ctx, p) {
        const t = ctx.theme, hello = app.core.hello || {};
        const lines = [
            app.t('about.version', { v: app.version }),
            app.t('about.core', { v: hello.version || app.t('common.unknown') }),
            app.t('about.api', { v: 'core proto ' + (hello.proto || '?') }),
            app.t('about.experimental'), app.t('about.noContent'), app.t('about.license')];
        lines.forEach((l, i) => p.add(kit.para(ctx, 'set:about:' + i, l, { width: paneW(ctx), color: i < 3 ? t.colors.text : t.colors.textDim })));
        const tm = ui.Column({ key: 'set:about:tmdb', gap: t.space(1), background: t.colors.surface, radius: t.radius.md, padding: t.space(2) });
        tm.add(ui.Text({ key: 'set:about:tmdb:logo', text: 'TMDB', style: t.type.section, color: '#01B4E4' }));
        tm.add(kit.para(ctx, 'set:about:tmdb:ru', app.t('about.tmdb'), { width: paneW(ctx) - t.space(4) }));
        if (app.lang !== 'en') tm.add(kit.para(ctx, 'set:about:tmdb:en', app.t('about.tmdbEn'), { width: paneW(ctx) - t.space(4) }));
        p.add(tm);
    }
    function paneW(ctx) { return kit.mainWidth(ctx) - catW(ctx) - 2 * ctx.theme.space(4); }
    function catW(ctx) { return Math.min(380, Math.round(kit.mainWidth(ctx) * 0.26)); }
    const PANES = { profile: profile, tmdb: tmdb, parsers: parsers, torrserver: torrserver, player: player, network: network, cache: cache, diag: diag, about: about };

    scr.build = function (ctx) {
        const t = ctx.theme;
        const body = ui.Row({ key: 'set:body', grow: 1, align: 'stretch' });
        // the title stays above the category list: scrolling to «О программе» no longer cuts it at the top
        const catCol = ui.Column({ key: 'set:catcol', width: catW(ctx), align: 'stretch', background: t.colors.bg, padding: [t.space(2), 0, 0, 0] });
        catCol.add(ui.Container({ key: 'set:titlebox', padding: [0, t.space(2)] }).add(ui.Text({ key: 'set:title', text: app.t('settings.title'), style: t.type.section, color: t.colors.text })));
        const cats = ui.ScrollView({ key: 'set:cats', direction: 'y', grow: 1, padding: [t.space(1), t.space(2), t.space(2), t.space(2)], gap: t.space(1), align: 'stretch', focusScope: 'set:cats' });
        CATS.forEach(c => {
            const on = m.cat === c;
            cats.add(ui.Button({ key: 'set:cat:' + c, label: app.t('settings.cat.' + c), variant: 'rail', background: on ? kit.SELECTED.fill : undefined, focusBackground: on ? kit.SELECTED.focusFill : undefined, labelColor: on ? t.colors.text : t.colors.textDim, padding: [0, t.space(2)], onPress: () => { m.cat = c; m.dialog = null; refresh(); } }, t));
        });
        catCol.add(cats);
        const pane = kit.page(ctx, 'set:pane', { gap: t.space(1.5), props: { focusScope: 'set:pane' } });
        pane.add(kit.heading(ctx, 'set:pane:title', app.t('settings.cat.' + m.cat), t.type.bodyStrong));
        if (!app.settings && m.cat !== 'about' && m.cat !== 'diag') pane.add(kit.para(ctx, 'set:loading', app.core.up ? app.t('common.loading') : app.t('core.down')));
        else PANES[m.cat](ctx, pane);
        body.add(catCol, pane);
        const layers = [];
        if (m.dialog === 'audioWarn') layers.push(kit.dialog(ctx, 'set:dlg', app.t('settings.drive.audioOnly'), app.t('settings.drive.audioWarn'), [
            { key: 'set:dlg:ok', label: app.t('settings.drive.audioConfirm'), variant: 'primary', onPress: guard(() => {
                if (!app.drive.parked()) { closeDialog(); app.toast(app.t('settings.drive.parkedOnly'), 3500); return; }
                closeDialog(); app.driveOn({ 'playback.drivingMode': 'audioOnly' }).then(refresh);
            }) },
            { key: 'set:dlg:cancel', label: app.t('common.cancel'), onPress: closeDialog }]));
        return kit.frame(ctx, 'settings', body, layers);
    };
    return scr;
}

/**
 * Editor for one parser or TorrServer entry. kind 'parser' | 'ts'. Secrets are never shown: an empty
 * secret field means "keep the stored one"; «Очистить» in the keyboard + Готово sends "" (clear).
 */
function entryEditor(app, kind, args) {
    const isP = kind === 'parser', listKey = isP ? 'parsers' : 'torrservers';
    const orig = args.item;
    const e = orig ? SM.writable(orig) : (isP ? { entryId: SM.newEntryId('p'), type: 'jacred', name: '', url: '', enabled: true, priority: 0 } : { entryId: SM.newEntryId('ts'), name: '', url: '', user: '', primary: false });
    let secret;                    // undefined: keep; string: new value ('' clears)
    // focus starts on the first field, not on the rail («Главная») as before
    const scr = { id: 'edit:' + kind, initialFocus: isP ? 'ed:type' : 'ed:name' };
    const refresh = () => app.host.refresh(scr);
    // ADR-0020: no settings changes while moving (rev 4: unless mode 3 is armed, drive.restricted()); an
    // editor left open when the car starts shows a note
    const onDrive = () => refresh();
    app.on('drive', onDrive);
    scr.onPop = () => app.removeListener('drive', onDrive);
    function guard(fn) {
        return function () {
            if (app.drive.restricted()) { app.toast(app.t('common.movingBlocked')); return; }
            return fn.apply(null, arguments);
        };
    }
    function kb(title, value, mode, fn, max) { app.open('keyboard', { title: title, value: value || '', mode: mode, maxLength: max || 2048, onDone: v => { fn(v); refresh(); } }); }
    const saveEntry = guard(function () {
        const prob = SM.urlProblem(e.url, false);
        if (prob) { app.toast(app.t('settings.urlInvalid'), 4000); return; }
        if (!isP && !SM.tsUserOk(e.user)) { app.toast(app.t('settings.ts.userColon'), 4000); return; }
        const cur = (SM.value(app, listKey) || []).map(SM.writable);
        const item = Object.assign({}, e);
        if (!item.name) delete item.name;
        if (!isP && !item.user) delete item.user;
        if (secret !== undefined) item[isP ? 'apiKey' : 'password'] = secret;
        const i = cur.findIndex(x => x.entryId === item.entryId);
        if (i >= 0) cur[i] = item;
        else {
            if (isP) item.priority = cur.length ? Math.min(100, Math.max.apply(null, cur.map(x => x.priority)) + 1) : 0;
            else item.primary = !cur.length;
            cur.push(item);
        }
        SM.save(app, { [listKey]: cur }).then(ok => { if (ok) app.host.back('saved'); });
    });
    const remove = guard(function () {
        let cur = (SM.value(app, listKey) || []).map(SM.writable).filter(x => x.entryId !== e.entryId);
        if (!isP && cur.length && !cur.some(x => x.primary)) cur[0].primary = true;
        SM.save(app, { [listKey]: cur }).then(ok => { if (ok) app.host.back('deleted'); });
    });
    scr.model = e;
    scr.setSecret = s => { secret = s; };
    scr.save = saveEntry;
    scr.build = function (ctx) {
        // compact: the title shares its row with Сохранить / Удалить / Отмена, so the parser editor (five
        // fields) fits the 638 px layer and the buttons are never below its edge
        const t = ctx.theme, pg = kit.page(ctx, 'ed:page', { gap: t.space(1), padding: [t.space(2), t.space(4)] });
        const btns = [{ key: 'ed:save', label: app.t('common.save'), variant: 'primary', onPress: saveEntry }];
        if (orig) btns.push({ key: 'ed:delete', label: app.t('common.delete'), onPress: remove });
        btns.push({ key: 'ed:cancel', label: app.t('common.cancel'), onPress: () => app.host.back('button') });
        pg.add(kit.header(ctx, 'ed:head', null, [
            kit.heading(ctx, 'ed:title', app.t(isP ? 'settings.edit.parser' : 'settings.edit.ts')),
            ui.Container({ key: 'ed:sp', grow: 1 }),
            kit.buttonRow(ctx, 'ed:buttons', btns)]));
        if (app.drive.restricted()) pg.add(ui.Text({ key: 'ed:moving', text: app.t('settings.editMoving'), style: t.type.secondary, color: t.colors.warning }));
        if (isP) pg.add(kit.choiceRow(ctx, 'ed:type', app.t('settings.parser.type'), e.type, guard(() => { const types = ['jackett', 'jacred', 'prowlarr']; e.type = types[(types.indexOf(e.type) + 1) % types.length]; refresh(); })));
        pg.add(kit.choiceRow(ctx, 'ed:name', app.t('settings.parser.name'), e.name || app.t('common.notSet'), () => kb(app.t('settings.parser.name'), e.name, 'text', v => { e.name = v.slice(0, 64); }, 64)));
        const warn = e.url && /^http:/i.test(e.url) ? ' · ' + app.t('settings.httpWarn') : '';
        pg.add(kit.choiceRow(ctx, 'ed:url', app.t('settings.parser.url'), (e.url || app.t('common.notSet')) + warn, () => kb(app.t('settings.parser.url'), e.url, 'url', v => { e.url = v.trim(); })));
        if (isP) {
            const had = orig && orig.apiKeySet;
            pg.add(kit.choiceRow(ctx, 'ed:secret', app.t('settings.parser.apiKey'), secret !== undefined ? (secret ? app.t('common.set') : app.t('common.notSet')) : app.t(had ? 'common.set' : 'common.notSet'), () => kb(app.t('settings.parser.apiKey'), '', 'secret', v => { secret = v; }, 512)));
            pg.add(kit.choiceRow(ctx, 'ed:enabled', app.t('settings.parser.enabled'), app.t(e.enabled ? 'common.on' : 'common.off'), guard(() => { e.enabled = !e.enabled; refresh(); })));
        } else {
            const had = orig && orig.passwordSet;
            pg.add(kit.choiceRow(ctx, 'ed:user', app.t('settings.ts.user'), e.user || app.t('common.notSet'), () => kb(app.t('settings.ts.user'), e.user, 'url', v => { e.user = v.slice(0, 128); }, 128)));
            pg.add(kit.choiceRow(ctx, 'ed:secret', app.t('settings.ts.password'), secret !== undefined ? (secret ? app.t('common.set') : app.t('common.notSet')) : app.t(had ? 'common.set' : 'common.notSet'), () => kb(app.t('settings.ts.password'), '', 'secret', v => { secret = v; }, 256)));
        }
        return kit.frame(ctx, 'settings', pg);
    };
    return scr;
}

/**
 * The agreement for «Видео в движении (для пассажиров)» (ADR-0020): full screen, only while parked, never
 * pre-accepted; «Я понимаю риски и принимаю условия» is at the end of the text (reaching it scrolls the
 * page to its end) and works only once the page was scrolled to the end. Leaving or «Отмена» changes nothing.
 */
function consentScreen(app, args) {
    const scr = { id: 'consent', initialFocus: 'consent:cancelTop' };
    // closed by a start of the car also when another screen covers it (host.close)
    const onDrive = () => { if (!app.drive.parked()) { app.toast(app.t('settings.drive.parkedOnly'), 3500); app.host.close(scr); } };
    app.on('drive', onDrive);
    scr.onShow = onDrive;
    scr.onPop = () => app.removeListener('drive', onDrive);
    function atEnd() {
        const pg = app.host.scene.find('consent:page');
        return !!pg && pg.state.max != null && pg.state.scroll >= pg.state.max - 2;
    }
    function accept() {
        if (!app.drive.parked()) { app.toast(app.t('settings.drive.parkedOnly'), 3500); return; }
        if (!atEnd()) { app.toast(app.t('consent.scroll')); return; }
        app.host.back('accepted');
        args.onAccept();
    }
    scr.accept = accept;
    scr.build = function (ctx) {
        const t = ctx.theme, W = ctx.view.safe.w - 2 * t.space(8);
        const pg = kit.page(ctx, 'consent:page', { gap: t.space(2), padding: [t.space(3), t.space(8)] });
        pg.add(ui.Row({ key: 'consent:head', gap: t.space(3), align: 'center' }).add(
            kit.heading(ctx, 'consent:title', app.t('consent.title')),
            ui.Button({ key: 'consent:cancelTop', label: app.t('common.cancel'), variant: 'secondary', onPress: () => app.host.back('button') }, t)));
        pg.add(ui.Text({ key: 'consent:scrollHint', text: app.t('consent.scroll'), style: t.type.secondary, color: t.colors.warning }));
        ['consent.p1', 'consent.p2', 'consent.p3', 'consent.p4', 'consent.p5', 'consent.p6'].concat(app.lang === 'en' ? [] : 'consent.en').forEach((k, i) => pg.add(ui.Text({ key: 'consent:p' + i, text: app.t(k), style: k === 'consent.en' ? t.type.secondary : t.type.body, color: k === 'consent.en' ? t.colors.textDim : t.colors.text, maxLines: 12, width: W })));
        pg.add(ui.Text({ key: 'consent:version', text: app.t('consent.version', { v: SM.CONSENT_VERSION }), style: t.type.secondary, color: t.colors.textDim }));
        pg.add(kit.buttonRow(ctx, 'consent:buttons', [
            { key: 'consent:accept', label: app.t('consent.accept'), variant: 'primary', onPress: accept },
            { key: 'consent:cancel', label: app.t('common.cancel'), onPress: () => app.host.back('button') }]));
        return kit.frame(ctx, null, pg);
    };
    return scr;
}

module.exports = { settingsScreen: settingsScreen, entryEditor: entryEditor, consentScreen: consentScreen, CATS: CATS };
