// SPDX-License-Identifier: MIT
'use strict';
// Diagnostics: the UI's own counters (renderer link, frames, picture budget, park gate) and Core's
// diag.status (no URLs, no secrets by contract). For bug reports from the car; nothing is sent anywhere.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');

/** TMDB key line (ADR-0026): built-in / stored by an earlier install / none in this build; a damaged
 *  key file (tmdbKeyError) is named as such, not as "no key". */
function keySource(st) {
    const src = st.tmdbKeySource || (st.tmdbKey ? 'user' : 'none');
    if (src === 'builtin') return 'built-in';
    const damaged = st.tmdbKeyError ? 'built-in key file ' + st.tmdbKeyError + ' (reinstall cinedrive-d)' : '';
    if (src === 'user') return 'stored (no built-in key)' + (damaged ? '; ' + damaged : '');
    return damaged ? 'none: ' + damaged : 'none: this build has no TMDB key';
}

function diagScreen(app) {
    const m = { s: { status: 'idle' } };
    const scr = { id: 'diag', initialFocus: 'diag:refresh', model: m };
    const load = () => U.load(app, scr, m.s, 'diag.status', {}, { keep: true });
    scr.onShow = () => { if (m.s.status === 'idle') load(); };

    function lines() {
        const out = [], img = app.images, link = app.link || {}, h = app.host;
        out.push(['diag.ui', 'CINEDRIVE ' + app.version + ' · ' + (app.platform ? app.platform.name : '?')]);
        out.push(['diag.ui', app.t('diag.renderer', { v: (link.native ? 'mgu-render/1' : 'upstream') + (link.xready && link.xready.caps ? ' · touch ' + !!link.xready.caps.touch + ' · gate ' + !!link.xready.caps.controller + ' · video ' + !!link.xready.caps.video : '') })]);
        out.push(['diag.ui', app.t('diag.frames', { n: h.stats.frames }) + ' · keepalive ' + h.stats.keepalives]);
        out.push(['diag.ui', app.t('diag.images', { n: img.count, mb: (img.used / 1048576).toFixed(1), max: Math.round(img.budgetBytes / 1048576) }) + ' · refused ' + img.stats.refused + ' · failed ' + img.stats.failures]);
        const d = app.drive.decision();
        out.push(['diag.park', (app.drive.parked() ? 'parked' : 'moving/unknown') + ' (' + app.drive.reason() + ') · video ' + d.video + ' · audio ' + d.audio + ' · ' + d.reason]);
        const s = m.s.data;
        if (s) {
            out.push(['diag.core', s.version + ' · proto ' + s.proto + ' · api ' + s.api + ' · ' + s.platform + ' · up ' + s.uptimeS + ' s']);
            out.push(['diag.core', 'net ' + s.net.state + ' · tmdb ' + s.net.tmdb]);
            out.push(['diag.core', 'settings ' + (s.settings.loaded ? 'ok' : 'error ' + (s.settings.error || '')) + ' · tmdb key ' + keySource(s.settings) + ' · parsers ' + s.settings.parsers + ' · torrservers ' + s.settings.torrservers]);
            out.push(['diag.core', 'storage ' + (s.storage.readOnly ? 'read-only' : 'ok') + ' · bookmarks ' + s.storage.bookmarks + ' · history ' + s.storage.history + ' · progress ' + s.storage.progress]);
            out.push(['diag.core', 'cache ' + app.fmt.size(s.cache.imageBytes + s.cache.jsonBytes) + ' / ' + app.fmt.size(s.cache.maxBytes)]);
            out.push(['diag.player', 'player-ctl ' + s.player.ctl]);
        } else out.push(['diag.core', m.s.status === 'error' ? kit.errorText(app, m.s.error) : app.t('common.loading')]);
        return out;
    }
    scr.lines = lines;
    scr.build = function (ctx) {
        const t = ctx.theme, pg = kit.page(ctx, 'diag:page', { gap: t.space(1) });
        pg.add(ui.Row({ key: 'diag:head', gap: t.space(3), align: 'center' }).add(kit.heading(ctx, 'diag:title', app.t('diag.title')),
            ui.Button({ key: 'diag:refresh', label: app.t('diag.refresh'), variant: 'secondary', onPress: () => { load(); app.host.refresh(scr); } }, t)));
        lines().forEach((l, i) => pg.add(ui.Text({ key: 'diag:l' + i, text: app.t(l[0]) + ': ' + l[1], style: t.type.secondary, color: t.colors.text, maxLines: 2, width: kit.mainWidth(ctx) - t.space(8) })));
        return kit.frame(ctx, 'settings', pg);
    };
    return scr;
}

module.exports = { keySource: keySource, diagScreen: diagScreen };
