// SPDX-License-Identifier: MIT
'use strict';
// First-run wizard (shown when nothing is configured: no TMDB key, no parser, no TorrServer). Nothing is
// preset (ADR-0007/0008): every address and key is typed by the user on the on-screen keyboard.
//   1 language → 2 how: «Быстро: два адреса» (a JacRed and a TorrServer address, no keys; TMDB key later) /
//   «Пошагово» / «Позже» → TMDB key → parser (type, address, key) → TorrServer (address, login, password)
//   → playback (resume, next episode, max quality) → done.
// Each step saves through settings.set when «Далее» is pressed; Back goes one step back.
// ADR-0020: while moving it shows «остановитесь» and refuses every change (the keyboard does not open either);
// moving between steps, Back and «Позже» still work.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const SM = require('./settings_model');

const STEPS = ['lang', 'how', 'tmdb', 'parser', 'ts', 'prefs', 'finish'];

function wizardScreen(app) {
    const w = { step: 'lang', fast: false, tmdbKey: '', pType: 'jacred', pUrl: '', pKey: '', tsUrl: '', tsUser: '', tsPass: '', busy: false, test: '' };
    const scr = { id: 'wizard', initialFocus: null, model: w };
    const refresh = () => app.host.refresh(scr);
    const go = step => { w.step = step; w.test = ''; refresh(); };
    scr.go = go;
    const onDrive = () => refresh();
    app.on('drive', onDrive);
    scr.onPop = () => app.removeListener('drive', onDrive);
    function guard(fn) {
        return function () {
            if (app.drive.moving()) { app.toast(app.t('common.movingBlocked')); return undefined; }
            return fn.apply(null, arguments);
        };
    }
    scr.onBack = () => {
        if (w.step === 'lang' || w.closing) return false;
        if (w.step === 'two') { go('how'); return true; }
        const i = STEPS.indexOf(w.step);
        go(STEPS[Math.max(0, i - 1)]);
        return true;
    };
    function kb(title, value, mode, fn, max) { app.open('keyboard', { title: title, value: value || '', mode: mode, maxLength: max || 2048, onDone: v => { fn(v); refresh(); } }); }
    function saveThen(patch, next) {
        if (w.busy) return;
        if (app.drive.moving()) { app.toast(app.t('common.movingBlocked')); return; }
        w.busy = true;
        SM.save(app, patch, { quiet: true }).then(ok => { w.busy = false; if (ok) go(next); else refresh(); });
    }
    function parserItem(type, url, key) {
        const it = { entryId: SM.newEntryId('p'), type: type, url: url, enabled: true, priority: 0 };
        if (key) it.apiKey = key;
        return it;
    }
    function tsItem(url, user, pass) {
        const it = { entryId: SM.newEntryId('ts'), url: url, primary: true };
        if (user) it.user = user;
        if (pass) it.password = pass;
        return it;
    }
    function urlOk(u) { if (SM.urlProblem(u, false)) { app.toast(app.t('settings.urlInvalid'), 4000); return false; } return true; }
    scr.saveTwo = () => {
        if (!urlOk(w.pUrl) || !urlOk(w.tsUrl)) return;
        saveThen({ parsers: [parserItem('jacred', w.pUrl)], torrservers: [tsItem(w.tsUrl)] }, 'finish');
    };
    function next() {
        const s = w.step;
        if (s === 'tmdb') { if (w.tmdbKey) saveThen({ 'tmdb.key': w.tmdbKey }, 'parser'); else go('parser'); return; }
        if (s === 'parser') {
            if (!w.pUrl) { go('ts'); return; }
            if (!urlOk(w.pUrl)) return;
            saveThen({ parsers: [parserItem(w.pType, w.pUrl, w.pKey)] }, 'ts');
            return;
        }
        if (s === 'ts') {
            if (!w.tsUrl) { go('prefs'); return; }
            if (!urlOk(w.tsUrl)) return;
            saveThen({ torrservers: [tsItem(w.tsUrl, w.tsUser, w.tsPass)] }, 'prefs');
            return;
        }
        go(STEPS[STEPS.indexOf(s) + 1]);
    }
    scr.next = next;
    function finish() { w.closing = true; app.host.back('wizard-done'); const home = app.host.topScreen(); if (home && home.load) home.load(); }

    function body(ctx, col) {
        const t = ctx.theme, W = ctx.view.safe.w - 2 * t.space(8), s = w.step;
        const field = (key, label, value, onPress) => col.add(kit.choiceRow(ctx, key, label, value, onPress));
        const shown = v => v || app.t('common.notSet');
        if (s === 'lang') {
            col.add(kit.heading(ctx, 'wz:h', app.t('wizard.lang.title')));
            ['ru', 'en'].forEach(l => col.add(kit.choiceRow(ctx, 'wz:lang:' + l, app.t('settings.lang.' + l), app.lang === l ? '●' : '', guard(() => {
                SM.save(app, { 'ui.language': l }, { quiet: true }).then(ok => { if (ok) { app.setLanguage(l); go('how'); } });
            }))));
        } else if (s === 'how') {
            col.add(kit.heading(ctx, 'wz:h', app.t('wizard.fast.title')));
            col.add(kit.choiceRow(ctx, 'wz:two', app.t('wizard.fast.two'), '', () => go('two')));
            col.add(kit.para(ctx, 'wz:twoHint', app.t('wizard.fast.twoHint'), { width: W }));
            col.add(kit.choiceRow(ctx, 'wz:full', app.t('wizard.fast.full'), '', () => go('tmdb')));
            col.add(kit.choiceRow(ctx, 'wz:later', app.t('wizard.fast.later'), '', () => finish()));
        } else if (s === 'two') {
            col.add(kit.heading(ctx, 'wz:h', app.t('wizard.two.title')));
            field('wz:two:p', app.t('wizard.two.parser'), shown(w.pUrl), () => kb(app.t('wizard.two.parser'), w.pUrl, 'url', v => { w.pUrl = v.trim(); }));
            field('wz:two:ts', app.t('wizard.two.ts'), shown(w.tsUrl), () => kb(app.t('wizard.two.ts'), w.tsUrl, 'url', v => { w.tsUrl = v.trim(); }));
            col.add(kit.buttonRow(ctx, 'wz:nav', [{ key: 'wz:save', label: app.t('common.save'), variant: 'primary', onPress: scr.saveTwo }, { key: 'wz:back', label: app.t('common.back'), onPress: () => go('how') }]));
            return;
        } else if (s === 'tmdb') {
            col.add(kit.heading(ctx, 'wz:h', app.t('wizard.tmdb.title')));
            col.add(kit.para(ctx, 'wz:text', app.t('wizard.tmdb.text'), { width: W, maxLines: 4 }));
            field('wz:tmdb:key', app.t('settings.tmdbKey'), w.tmdbKey ? app.t('common.set') : app.t('common.notSet'), () => kb(app.t('settings.tmdbKey'), '', 'secret', v => { w.tmdbKey = v.trim(); }, 512));
        } else if (s === 'parser') {
            col.add(kit.heading(ctx, 'wz:h', app.t('wizard.parser.title')));
            col.add(kit.para(ctx, 'wz:text', app.t('wizard.parser.text'), { width: W }));
            field('wz:p:type', app.t('settings.parser.type'), w.pType, guard(() => { const ty = ['jackett', 'jacred', 'prowlarr']; w.pType = ty[(ty.indexOf(w.pType) + 1) % ty.length]; refresh(); }));
            field('wz:p:url', app.t('settings.parser.url'), shown(w.pUrl), () => kb(app.t('settings.parser.url'), w.pUrl, 'url', v => { w.pUrl = v.trim(); }));
            if (w.pType !== 'jacred') field('wz:p:key', app.t('settings.parser.apiKey'), w.pKey ? app.t('common.set') : app.t('common.notSet'), () => kb(app.t('settings.parser.apiKey'), '', 'secret', v => { w.pKey = v.trim(); }, 512));
        } else if (s === 'ts') {
            col.add(kit.heading(ctx, 'wz:h', app.t('wizard.ts.title')));
            col.add(kit.para(ctx, 'wz:text', app.t('wizard.ts.text'), { width: W }));
            field('wz:ts:url', app.t('settings.ts.url'), shown(w.tsUrl), () => kb(app.t('settings.ts.url'), w.tsUrl, 'url', v => { w.tsUrl = v.trim(); }));
            field('wz:ts:user', app.t('settings.ts.user'), shown(w.tsUser), () => kb(app.t('settings.ts.user'), w.tsUser, 'url', v => { w.tsUser = v.trim().slice(0, 128); }, 128));
            field('wz:ts:pass', app.t('settings.ts.password'), w.tsPass ? app.t('common.set') : app.t('common.notSet'), () => kb(app.t('settings.ts.password'), '', 'secret', v => { w.tsPass = v; }, 256));
        } else if (s === 'prefs') {
            col.add(kit.heading(ctx, 'wz:h', app.t('wizard.prefs.title')));
            const on = b => app.t(b ? 'common.on' : 'common.off');
            field('wz:pr:resume', app.t('settings.player.resume'), on(SM.value(app, 'player.resume')), guard(() => SM.save(app, { 'player.resume': !SM.value(app, 'player.resume') }, { quiet: true }).then(refresh)));
            field('wz:pr:next', app.t('settings.player.autoNext'), on(SM.value(app, 'player.autoNext')), guard(() => SM.save(app, { 'player.autoNext': !SM.value(app, 'player.autoNext') }, { quiet: true }).then(refresh)));
            field('wz:pr:res', app.t('settings.player.maxRes', { v: SM.value(app, 'player.maxResolution') }), '', guard(() => SM.save(app, { 'player.maxResolution': SM.cycle('player.maxResolution', SM.value(app, 'player.maxResolution')) }, { quiet: true }).then(refresh)));
        } else if (s === 'finish') {
            col.add(kit.heading(ctx, 'wz:h', app.t('wizard.finish.title')));
            col.add(kit.para(ctx, 'wz:text', app.t('wizard.finish.text'), { width: W }));
            col.add(kit.buttonRow(ctx, 'wz:nav', [{ key: 'wz:go', label: app.t('wizard.finish.go'), variant: 'primary', onPress: finish }]));
            return;
        }
        if (s !== 'lang' && s !== 'how') {
            col.add(kit.buttonRow(ctx, 'wz:nav', [
                { key: 'wz:next', label: app.t('common.next'), variant: 'primary', onPress: next },
                { key: 'wz:skip', label: app.t('common.skip'), onPress: () => go(STEPS[STEPS.indexOf(s) + 1]) },
                { key: 'wz:back', label: app.t('common.back'), onPress: () => scr.onBack() }]));
        }
    }

    scr.build = function (ctx) {
        const t = ctx.theme;
        const pg = kit.page(ctx, 'wz:page', { gap: t.space(2), padding: [t.space(3), t.space(8)] });
        const idx = w.step === 'two' ? 2 : STEPS.indexOf(w.step) + 1;
        if (app.drive.moving()) pg.add(kit.para(ctx, 'wz:moving', app.t('wizard.moving'), { width: ctx.view.safe.w - 2 * t.space(8), color: t.colors.warning }));
        pg.add(ui.Text({ key: 'wz:step', text: app.t('wizard.title') + ' · ' + app.t('wizard.step', { n: idx, m: STEPS.length }), style: t.type.secondary, color: t.colors.accentHi }));
        body(ctx, pg);
        return kit.frame(ctx, null, pg);
    };
    return scr;
}

module.exports = { wizardScreen: wizardScreen, STEPS: STEPS };
