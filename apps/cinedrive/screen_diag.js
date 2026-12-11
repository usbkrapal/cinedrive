// SPDX-License-Identifier: MIT
'use strict';
// Diagnostics: the UI's own counters (renderer link, frames, picture budget, park gate) and Core's
// diag.status (no URLs, no secrets by contract). For bug reports from the car; nothing is sent anywhere.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');
const SM = require('./settings_model');

/** TMDB key line (ADR-0026): built-in / stored by an earlier install / none in this build; a damaged
 *  key file (tmdbKeyError) is named as such, not as "no key". */
function keySource(st) {
    const src = st.tmdbKeySource || (st.tmdbKey ? 'user' : 'none');
    if (src === 'builtin') return 'built-in';
    const damaged = st.tmdbKeyError ? 'built-in key file ' + st.tmdbKeyError + ' (reinstall cinedrive-d)' : '';
    if (src === 'user') return 'stored (no built-in key)' + (damaged ? '; ' + damaged : '');
    return damaged ? 'none: ' + damaged : 'none: this build has no TMDB key';
}

const CAUSE_RE = /^[A-Z0-9_]{1,40}$/;
const cause = c => (typeof c === 'string' && CAUSE_RE.test(c) ? c : '');
/** "12-06 10:15:03 UTC" from epoch ms (Core and UI run on the same unit; UTC avoids a TZ guess). */
function stamp(ms) {
    if (!(ms > 0)) return '';
    const d = new Date(ms), two = n => (n < 10 ? '0' : '') + n;
    return two(d.getUTCMonth() + 1) + '-' + two(d.getUTCDate()) + ' ' + two(d.getUTCHours()) + ':' + two(d.getUTCMinutes()) + ':' + two(d.getUTCSeconds()) + ' UTC';
}
/** Core's ISO clock -> "2026-12-06 10:15:03 UTC" (anything else shown as text, cut to 40). */
function isoText(v) {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(String(v || ''));
    return m ? m[1] + ' ' + m[2] + ' UTC' : String(v || '').slice(0, 40);
}
/** "22:13:20" from epoch ms (UTC) when refMs is the same UTC day, else the full stamp(). */
function clockOnly(ms, refMs) {
    const full = stamp(ms);
    if (!full) return '';
    return refMs > 0 && stamp(refMs).slice(0, 5) === full.slice(0, 5) ? full.slice(6, 14) : full;
}
/** The lease's ISO `updated` -> "12-06 10:00:00 UTC" like the other times (anything else cut to 24). */
function leaseText(v) {
    const t = Date.parse(String(v || ''));
    return isFinite(t) && /^\d{4}-\d{2}-\d{2}T/.test(String(v)) ? stamp(t) : String(v || '').slice(0, 24);
}
function reasonText(app, k) { const s = app.t('net.reason.' + k); return s !== 'net.reason.' + k ? s : String(k || ''); }

/**
 * The network lines of diag.status (contract 1.1; a 1.0 Core sends only state/tmdb): state, where names
 * are resolved (uplink lease DNS or the system resolver), the lease, Core's clock (the build date only
 * when the clock is behind it), then the last error per service with its cause (errorLines). No hosts or
 * addresses (none in the contract). opts.errors === false leaves the per-service lines out (the screen
 * shows them in the other column).
 */
function netLines(app, s, opts) {
    const n = s.net || {}, out = [];
    const st = k => app.t('settings.net.' + (k || 'unknown'));
    let l = app.t('diag.netState', { v: st(n.state), tmdb: st(n.tmdb) });
    if (n.cached === true) l += ' · ' + app.t('diag.cached');
    const why = n.state === 'offline' || n.state === 'degraded' ? [n.reason ? reasonText(app, n.reason) : '', cause(n.cause)].filter(Boolean).join(' ') : '';
    if (why) l += ' · ' + why;
    out.push(l);
    if (n.dnsSource) {
        let d = n.dnsSource === 'lease' ? app.t('diag.names.lease', { n: n.dnsServers || 0 }) : app.t('diag.names.system');
        if (n.lease === true && n.leaseUpdated) d += ' · ' + app.t('diag.lease', { v: app.t('diag.leaseUpdated', { v: leaseText(n.leaseUpdated) }) });
        else if (n.lease != null) d += ' · ' + app.t('diag.lease', { v: app.t(n.lease ? 'common.yes' : 'common.no') });
        // 1.3: TMDB names asked elsewhere (the switch «Другой DNS для TMDB»), or why that failed
        if (n.tmdbDns && n.tmdbDns.mode === 'quad9' && SM.dnsText(app, n.tmdbDns)) d += ' · TMDB: ' + SM.dnsText(app, n.tmdbDns).replace(/^DNS: /, '');
        out.push(d);
    }
    if (n.dnsError && cause(n.dnsError.cause)) out.push(app.t('diag.dnsError', { c: cause(n.dnsError.cause), time: stamp(n.dnsError.at) }));
    if (n.clock) {
        let c = app.t('diag.clock', { v: isoText(n.clock) });
        if (n.clockBehind === true) {
            c += ' ' + app.t('diag.clockBehind');
            if (n.buildFloor) c += ' · ' + app.t('diag.buildFloor', { v: String(n.buildFloor).slice(0, 10) });
        }
        if (n.clockSuspect === true) c += ' · ' + app.t('net.clock');
        out.push(c);
    }
    if (!opts || opts.errors !== false) errorLines(app, s).forEach(x => out.push(x.service ? x.text : app.t('diag.errors') + ': ' + x.text));
    return out;
}

/** Last error per service: [{service, text}] («tmdb: ECONNREFUSED 22:13:20 · снова OK 22:13:25», «images: DNS ENOTFOUND 11-14 22:13:20 UTC»);
 *  [{service: '', text: 'no errors'}] when Core reports none; [] from a 1.0 Core. */
function errorLines(app, s) {
    const n = s.net || {};
    if (!n.errors) return [];
    const keys = ['tmdb', 'images', 'parser', 'torrserver'].filter(k => n.errors[k]);
    if (!keys.length) return [{ service: '', text: app.t('diag.noErrors') }];
    const now = Date.parse(String(n.clock || ''));     // Core's clock: times of today show without the date
    return keys.map(k => {
        const e = n.errors[k];
        // short: «unreachable» is implied by its cause code (ECONNREFUSED, EHOSTUNREACH, ...); dns / tls stay
        const kind = e.kind === 'unreachable' && cause(e.cause) ? '' : reasonText(app, e.kind);
        let x = app.t('diag.err', { service: k, kind: kind, cause: cause(e.cause), time: clockOnly(e.at, now) }).replace(/ {2,}/g, ' ');
        if (e.okAt > (e.at || 0)) x += ' · ' + app.t('diag.errOk', { time: clockOnly(e.okAt, e.at) });
        return { service: k, text: x };
    });
}

/** diag.net reply -> one line «DNS: OK (lease, 4 адр., 5 мс) · HTTPS: OK 401 (40 мс)» or the failure with its cause. */
function netTestText(app, r) {
    const ok = app.t('diag.netOk'), fail = app.t('diag.netFail'), d = r.dns || {}, h = r.https || {};
    const parts = [];
    parts.push(d.ok ? app.t('diag.netDns', { r: ok, src: d.source || '?', n: d.addresses || 0, ms: d.ms || 0 })
        : app.t('diag.netDnsFail', { r: fail, c: cause(d.cause), src: d.source || '?', ms: d.ms || 0 }).replace(/ {2,}/g, ' '));
    if (!d.ok && !h.ok && !h.ms && !h.cause) parts.push(app.t('diag.netSkipped'));
    else parts.push(h.ok ? app.t('diag.netHttps', { r: ok, status: h.status || '', ms: h.ms || 0 }).replace(/ {2,}/g, ' ')
        : app.t('diag.netHttpsFail', { r: fail, c: cause(h.cause) || (h.status ? 'HTTP ' + h.status : ''), ms: h.ms || 0 }).replace(/ {2,}/g, ' ') + (h.tls ? ' TLS' : ''));
    if (cause(d.quad9Cause)) parts.push(app.t('dns.quad9Fail', { c: d.quad9Cause }));
    let s = parts.join(' · ');
    if (r.clockSuspect === true) s += ' · ' + app.t('net.clock');
    else if (!d.ok && d.source !== 'literal') s += ' · ' + app.t('net.dnsHint');
    return { text: s, ok: !!(d.ok && h.ok) };
}

/** «3 (до 1.8 с)» / «0» for a stall counter of diag.status.relay */
function stallText(app, st) {
    if (!st || !(st.count > 0)) return '0';
    return app.t('diag.relay.stall', { n: st.count, s: (st.maxMs / 1000).toFixed(1) });
}

/** diag.status.relay (1.4, ADR-0034) -> one line: where the https relay runs, the last relay's TLS and
 *  pacing, event-loop stalls of Core and of the relay process. No URLs, tokens or secrets exist there. */
function relayText(app, r) {
    if (!r) return null;
    const parts = [app.t('diag.relay.' + (r.mode === 'child' ? 'child' : 'core'))];
    if (r.restarts > 0) parts.push(app.t('diag.relay.restarts', { n: r.restarts }));
    if (r.rssMB > 0) parts.push(r.rssMB + ' MB');
    if (r.tls12) parts.push('TLS 1.2');
    const l = r.last;
    if (l) {
        parts.push(app.t('diag.relay.last', { tls: [l.tls, l.cipher].filter(Boolean).join(' ') || 'http', kbps: l.kbps | 0, gap: ((l.maxGapMs | 0) / 1000).toFixed(1) }));
        if (l.resumed) parts.push(app.t('diag.relay.resumed'));
    }
    parts.push(app.t('diag.relay.stalls', { core: stallText(app, r.loop), relay: stallText(app, r.relayLoop), saves: r.slowSaves ? r.slowSaves.count | 0 : 0 }));
    return parts.join(' · ');
}

function diagScreen(app) {
    const m = { s: { status: 'idle' }, net: null };
    const scr = { id: 'diag', initialFocus: 'diag:refresh', model: m };
    const load = () => U.load(app, scr, m.s, 'diag.status', {}, { keep: true });
    scr.onShow = () => { if (m.s.status === 'idle') load(); };
    // part of Settings: left open when the car starts, its actions refuse like there (ADR-0020 rev 4)
    const blocked = () => { if (!app.drive.restricted()) return false; app.toast(app.t('common.movingBlocked')); return true; };
    function netTest() {
        if (blocked()) return;
        if (m.net && m.net.running) return;
        m.net = { running: true, text: app.t('diag.netTesting'), ok: null };
        app.host.refresh(scr);
        app.call('diag.net', { target: 'tmdb' }).then(r => { m.net = netTestText(app, r); }, e => {
            m.net = { ok: false, text: e && e.code === 'unknown_cmd' ? app.t('diag.netUnsupported') : kit.errorText(app, e) };
        }).then(() => { load(); app.host.refresh(scr); });
    }
    scr.netTest = netTest;
    /** «Отправить отчёт»: the preview when it can be sent now, else the reason in a toast (the button stays). */
    function sendReport() {
        const why = kit.reportBlocker(app);
        if (why) { app.toast(kit.reportWhyText(app, why), 4000); return; }
        const le = kit.lastError(app);
        app.openReport(le ? { kind: 'manual', origin: 'diagnostics', error: le } : { kind: 'manual', origin: 'diagnostics' });
    }
    scr.sendReport = sendReport;
    // Core back up (same net state, so no other rebuild): the dim «служба не отвечает» line and the caps change
    U.listen(app, scr, 'core', st => { if (st === 'up') { load(); app.host.refresh(scr); } });

    /** [label key, text, column] rows; column 0 = this app (UI, park gate), 1 = Core and network. */
    function lines() {
        const out = [], img = app.images, link = app.link || {}, h = app.host;
        // compact rows (the car's layer is 638 px high): frames on the version line, parking and player
        // as labelled lines of this block
        out.push(['diag.ui', 'CINEDRIVE ' + app.version + ' · ' + (app.platform ? app.platform.name : '?') + ' · ' + app.t('diag.frames', { n: h.stats.frames }) + ' · keepalive ' + h.stats.keepalives, 0]);
        out.push(['diag.ui', app.t('diag.renderer', { v: (link.native ? 'mgu-render/1' : 'upstream') + (link.xready && link.xready.caps ? ' · touch ' + !!link.xready.caps.touch + ' · gate ' + !!link.xready.caps.controller + ' · video ' + !!link.xready.caps.video : '') }), 0]);
        out.push(['diag.ui', app.t('diag.images', { n: img.count, mb: (img.used / 1048576).toFixed(1), max: Math.round(img.budgetBytes / 1048576) }) + ' · refused ' + img.stats.refused + ' · failed ' + img.stats.failures, 0]);
        const d = app.drive.decision();
        out.push(['diag.ui', app.t('diag.park') + ': ' + (app.drive.parked() ? 'parked' : 'moving/unknown') + ' (' + app.drive.reason() + ') · video ' + d.video + ' · audio ' + d.audio + ' · ' + d.reason, 0]);
        // an UNKNOWN error that only a toast showed (kit.noteError): what, where, when; «Отправить отчёт» carries it
        // (kept 30 min: kit.lastError; its age says how old it is)
        const le = kit.lastError(app);
        if (le) out.push(['diag.lastError', [le.message, le.op || le.screen, clockOnly(le.at, Date.now()) + ' (' + app.t('diag.ago', { n: Math.max(0, Math.floor((Date.now() - le.at) / 60000)) }) + ')'].filter(Boolean).join(' · '), 0]);
        const s = m.s.data;
        if (s) {
            out.push(['diag.ui', app.t('diag.player') + ': player-ctl ' + s.player.ctl + ' · full screen ' + app.full.state(), 0]);
            if (s.runtime) out.push(['diag.system', app.t('diag.runtime', { node: String(s.runtime.node).slice(0, 32), openssl: String(s.runtime.openssl).slice(0, 32) }), 0]);
            // 1.4 (ADR-0034): the https relay and event-loop stalls, left column (the right one is full on the car)
            const rt = relayText(app, s.relay);
            if (rt) out.push(['diag.relay', rt, 0]);
            out.push(['diag.core', s.version + ' · proto ' + s.proto + ' · api ' + s.api + ' · ' + s.platform + ' · up ' + s.uptimeS + ' s', 1]);
            out.push(['diag.core', 'settings ' + (s.settings.loaded ? 'ok' : 'error ' + (s.settings.error || '')) + ' · tmdb key ' + keySource(s.settings) + ' · parsers ' + s.settings.parsers + ' · torrservers ' + s.settings.torrservers, 1]);
            out.push(['diag.core', 'storage ' + (s.storage.readOnly ? 'read-only' : 'ok') + ' · bookmarks ' + s.storage.bookmarks + ' · history ' + s.storage.history + ' · progress ' + s.storage.progress + ' · cache ' + app.fmt.size(s.cache.imageBytes + s.cache.jsonBytes) + ' / ' + app.fmt.size(s.cache.maxBytes), 1]);
            // 1.2: reports kept offline by Core (sent by themselves when the relay is reachable)
            if (s.reportsPending > 0) out.push(['diag.core', app.t('report.pending', { n: s.reportsPending }), 1]);
            netLines(app, s, { errors: false }).forEach(l => out.push(['diag.net', l, 1]));
            // the last error per service goes to the left column: the right one is full on the car (638 px layer)
            errorLines(app, s).forEach(x => out.push(['diag.errors', x.text, 0]));
        } else out.push(['diag.core', m.s.status === 'error' ? kit.errorText(app, m.s.error) : app.t('common.loading'), 1]);
        return out;
    }
    scr.lines = lines;
    scr.build = function (ctx) {
        const t = ctx.theme, pg = kit.page(ctx, 'diag:page', { gap: t.space(1.5), padding: [t.space(2), t.space(4)] });
        // nested under Settings: «← Назад» first; «Отправить отчёт» (ADR-0028) is ALWAYS in the header row (owner's
        // 0.1.6 car report: it was missing whenever the park gate did not read parked). The preview opens only when
        // it can (parked, Core up with reports); otherwise the press says why in a toast and a dim line below the
        // header says it too. Never a preview while moving: app.openReport refuses as well.
        // (narrower button padding and gaps: five controls in one row inside the 1510 px main column)
        // the last UNKNOWN error that only a toast showed (kit.noteError) goes along with the report
        const can = kit.canReport(app);
        const rb = kit.button(ctx, { key: 'diag:report', label: app.t('report.diagButton'), padding: [0, t.space(2.5)], onPress: sendReport });
        pg.add(kit.header(ctx, 'diag:head', null, [kit.heading(ctx, 'diag:title', app.t('diag.title')),
            ui.Button({ key: 'diag:refresh', label: app.t('diag.refresh'), variant: 'secondary', padding: [0, t.space(2.5)], onPress: () => { if (blocked()) return; load(); app.host.refresh(scr); } }, t),
            ui.Button({ key: 'diag:nettest', label: app.t('diag.netTest'), variant: 'secondary', padding: [0, t.space(2.5)], onPress: netTest }, t),
            rb], { gap: t.space(2) }));
        const W = kit.mainWidth(ctx) - t.space(8);
        // never a silent gap (owner's 0.1.6 car report: the button was not there and nothing said why): while
        // it cannot be offered (moving or the gate unknown, Core down, a Core without reports) a dim line says why
        if (!can) pg.add(kit.reportControl(ctx, 'diag:report', null, null, { width: W }));
        if (m.net) pg.add(ui.Text({ key: 'diag:netres', text: m.net.text, style: t.type.secondary, color: m.net.ok === true ? t.colors.success : m.net.ok === false ? t.colors.warning : t.colors.textDim, maxLines: 2, width: W }));
        // two columns (this app | Core and network): readable at 1790x638 without scrolling
        const gap = t.space(4), colW = Math.floor((W - gap) / 2);
        const cols = [ui.Column({ key: 'diag:c0', gap: t.space(0.5), width: colW }), ui.Column({ key: 'diag:c1', gap: t.space(0.5), width: colW })];
        let lastHead = [null, null];
        lines().forEach((l, i) => {
            const c = l[2] || 0;
            if (lastHead[c] !== l[0]) {
                lastHead[c] = l[0];
                cols[c].add(ui.Text({ key: 'diag:h' + i, text: app.t(l[0]), style: t.type.secondaryStrong, color: t.colors.text }));
            }
            cols[c].add(ui.Text({ key: 'diag:l' + i, text: l[1], style: t.type.secondary, color: t.colors.textDim, maxLines: 2, width: colW }));
        });
        pg.add(ui.Row({ key: 'diag:cols', gap: gap, align: 'start' }).add(cols[0], cols[1]));
        return kit.frame(ctx, 'settings', pg);
    };
    return scr;
}

module.exports = { keySource: keySource, netLines: netLines, errorLines: errorLines, leaseText: leaseText, netTestText: netTestText, relayText: relayText, diagScreen: diagScreen };
