// SPDX-License-Identifier: MIT
'use strict';
// «Отчёт разработчику» (ADR-0028, docs/CORE_API.md §9.2, docs/UI.md): the preview of an error report.
//   1. report.preview composes the report in Core (redacted status, network, last errors, Core and UI
//      log tails) and returns the exact request body; nothing is sent or written by a preview.
//   2. The screen shows that body readably (JSON fields as «key: value» lines, grouped in focusable
//      blocks the knob scrolls through) with its size and line counts.
//   3. Only «Отправить» sends it (report.send with the previewed reportId): Отправлено №id / Сохранено,
//      отправится при появлении связи / rejected. A build without the relay shows «Отправка отчётов не
//      настроена» and no «Отправить».
// Not while moving (the UI's park gate): the screen shows only a note then and sends nothing.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');
const { cleanLine } = require('./ui_log');

const CODE_RE = /[^A-Za-z0-9_.:-]/g;
const SCREEN_RE = /[^A-Za-z0-9_.-]/g;
const CAUSE_RE = /^[A-Z0-9_]{1,40}$/;
const UI_LOG_BYTES = 24000;          // the UI tail's share of the 64 KiB request line (Cyrillic is 2 bytes a char)
const LOG_LINES = 80;
const BLOCK_ROWS = 7;                // text rows per focusable block (one knob step scrolls about this much)
const MAX_WRAP_ROWS = 400;           // wrap limit per line: far above anything Core sends (<= 1000 chars a line)

function code(v) { const s = String(v == null ? '' : v).replace(CODE_RE, '_').slice(0, 64); return s || 'unknown'; }
function screenId(v) { const s = String(v == null ? '' : v).split(':')[0].replace(SCREEN_RE, '_').slice(0, 40); return s || 'unknown'; }
function text(v, n) { const s = cleanLine(v); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

/**
 * report.preview arguments from what a screen knows about the failure (sanitized to the contract's
 * patterns: an odd code or a control character must not make Core refuse the whole report).
 * @param {Object} app
 * @param {{kind?: string, origin?: string, error?: Object, screen?: string}} a
 */
function previewArgs(app, a) {
    const out = { kind: a.kind === 'error' ? 'error' : 'manual', origin: ['sources', 'player', 'settings', 'diagnostics'].indexOf(a.origin) >= 0 ? a.origin : 'diagnostics' };
    const e = a.error;
    if (e && e.code) {
        const x = { code: code(e.code) };
        if (typeof e.cause === 'string' && CAUSE_RE.test(e.cause)) x.cause = e.cause;
        if (e.screen) x.screen = screenId(e.screen);
        if (e.op) x.op = code(e.op);
        if (e.at > 0) x.at = Math.floor(e.at);
        if (e.title) x.title = text(e.title, 512);
        if (e.message) x.message = text(e.message, 300);
        if (e.detail) x.detail = text(e.detail, 200);
        out.error = x;
    }
    const d = app.drive, parked = !!(d && d.parked());
    let reason = '';
    try { reason = d ? d.reason() : ''; } catch (err) { reason = ''; }
    const appInfo = { version: String(app.version || '').slice(0, 32), park: parked ? 'parked' : reason === 'moving' ? 'driving' : 'unknown' };
    if (a.screen) appInfo.screen = screenId(a.screen);
    const mode = app.settings && app.settings['playback.drivingMode'];
    if (typeof mode === 'string') appInfo.drivingMode = mode.slice(0, 32);
    out.app = appInfo;
    // the newest UI lines that fit UI_LOG_BYTES, oldest first; the film sound's facts (this and the previous
    // session, kept after the player closed) are the last ones, so they are trimmed last
    let sound = [];
    try { sound = app.soundStats ? app.soundStats.summaryLines().map(cleanLine).slice(-LOG_LINES / 2) : []; } catch (err) { sound = []; }
    const tail = (app.uiLog ? app.uiLog.tail(LOG_LINES - sound.length) : []).concat(sound);
    const lines = [];
    let bytes = 0;
    for (let i = tail.length - 1; i >= 0; i--) {
        const b = Buffer.byteLength(tail[i]) + 8;
        if (bytes + b > UI_LOG_BYTES) break;
        bytes += b; lines.unshift(tail[i]);
    }
    if (lines.length) out.uiLog = lines;
    return out;
}

/**
 * The request body as readable lines [{depth, text}]: objects as «key:» with their fields below,
 * scalars as «key: value», arrays of scalars one element per line («– …»). Not JSON any more, but
 * every key and value of `text` is there (Core sends `text` byte for byte).
 */
function readableLines(textBody) {
    let v;
    try { v = JSON.parse(textBody); } catch (e) { return String(textBody).split(/\r?\n/).map(l => ({ depth: 0, text: l })); }
    const out = [];
    const scalar = x => (x === null ? 'null' : typeof x === 'string' ? x : String(x));
    function walk(x, key, depth) {
        const label = key == null ? '' : key + ': ';
        if (x && typeof x === 'object') {
            const isArr = Array.isArray(x), keys = isArr ? null : Object.keys(x);
            if (isArr ? !x.length : !keys.length) { if (key != null) out.push({ depth: depth, text: label + (isArr ? '[]' : '{}') }); return; }
            const d = key == null ? depth : depth + 1;
            if (key != null) out.push({ depth: depth, text: key + ':' + (isArr ? ' (' + x.length + ')' : '') });
            if (isArr) x.forEach((el, i) => { if (el && typeof el === 'object') walk(el, '#' + (i + 1), d); else out.push({ depth: d, text: '– ' + scalar(el) }); });
            else keys.forEach(k => walk(x[k], k, d));
            return;
        }
        out.push({ depth: depth, text: label + scalar(x) });
    }
    walk(v, null, 0);
    return out;
}

/**
 * @param {Object} app
 * @param {{kind?: string, origin?: string, error?: Object, screen?: string}} args
 */
function reportScreen(app, args) {
    // phase: idle | loading | preview | sending | sent | queued | rejected | failed
    const m = { phase: 'idle', preview: null, lines: null, result: null, err: null, expired: false };
    const scr = { id: 'report', initialFocus: 'rep:b0', model: m };
    let alive = true;
    const refresh = () => { if (alive) U.refreshSoon(app, scr); };

    function preview() {
        if (app.drive.moving()) return;
        m.phase = 'loading'; m.err = null; m.result = null;
        refresh();
        app.call('report.preview', previewArgs(app, args || {})).then(r => {
            if (!alive) return;
            m.preview = r; m.lines = readableLines(r.text); m.phase = 'preview';
            refresh();
        }, e => {
            if (!alive) return;
            m.phase = 'failed'; m.err = e;
            refresh();
        });
    }
    scr.preview = preview;

    function send() {
        if (app.drive.moving()) { app.toast(app.t('common.movingBlocked')); return; }
        const p = m.preview;
        if (m.phase !== 'preview' || !p || p.relay !== 'configured') return;
        m.phase = 'sending';
        app.host.refresh(scr);
        app.call('report.send', { reportId: p.reportId }).then(r => {
            if (!alive) return;
            m.phase = r.status; m.result = r; m.expired = false;
            // the toast-only error this report carried went out: the next manual report does not repeat it
            if (r.status === 'sent' || r.status === 'queued') kit.reportDone(app, args);
            if (app.reports) app.reports.pending = r.pending;
            app.host.refresh(scr);
            const done = app.host.scene.find('rep:done');
            if (done) app.host.focus.focus(done, 'press');
        }, e => {
            if (!alive) return;
            const c = e && e.code;
            if (c === 'expired') {                                // the user sees it again and presses again
                // idle: when the car moves now, the drive listener composes it at the next stop
                m.expired = true; m.phase = 'idle'; m.preview = null; m.lines = null;
                preview(); refresh(); return;
            }
            if (c === 'not_configured') { p.relay = 'none'; m.phase = 'preview'; refresh(); return; }
            m.phase = 'failed'; m.err = e;
            refresh();
        });
    }
    scr.send = send;

    scr.onShow = () => { if (m.phase === 'idle') preview(); };
    // parked again with nothing loaded yet (opened, then the car moved): compose it now
    U.listen(app, scr, 'drive', () => { if (m.phase === 'idle' && !app.drive.moving()) preview(); });
    const prevPop = scr.onPop;
    scr.onPop = () => { alive = false; if (prevPop) prevPop(); };

    function statusLine() {
        const t = app.t, p = m.preview;
        switch (m.phase) {
            case 'idle': case 'loading': return { text: m.expired ? t('report.expired') : t('report.loading'), tone: m.expired ? 'warn' : 'dim' };
            case 'sending': return { text: t('report.sending'), tone: 'dim' };
            case 'sent': return { text: t('report.sent', { id: (m.result && (m.result.relayId || m.result.reportId)) || '' }), tone: 'ok' };
            case 'queued': return { text: t('report.queued'), tone: 'ok' };
            case 'rejected': return { text: t('report.rejected'), tone: 'warn' };
            case 'failed': return { text: t('report.failed', { err: kit.errorText(app, m.err) }), tone: 'warn' };
            default:
                if (p && p.relay !== 'configured') return { text: t('report.notConfigured'), tone: 'warn' };
                return { text: m.expired ? t('report.expired') : t('report.intro'), tone: m.expired ? 'warn' : 'dim' };
        }
    }

    /**
     * The lines in focusable blocks of about BLOCK_ROWS text rows (the knob scrolls block by block).
     * Consent rule: every character the user is asked to send must be on screen. So nothing is
     * ellipsized: each line is wrapped here with the same text engine the layout uses, and every
     * wrapped row is its own one-line Text that fits its width; a line longer than a block continues
     * in the next block. (Runs of spaces show as one space: the engine's wrap collapses them.)
     */
    function blocks(ctx, W) {
        const t = ctx.theme, st = t.type.secondary, indent = t.space(3);
        const out = [];
        let cur = null, rows = 0;
        const newBlock = () => {
            cur = ui.Column({ key: 'rep:b' + out.length, focusable: true, minHeight: t.touch.minTarget, gap: 2, padding: [t.space(1), t.space(2)], radius: t.radius.md, background: t.colors.surface, focusBackground: t.colors.surfaceHigh, align: 'stretch' });
            out.push(cur); rows = 0;
        };
        (m.lines || []).forEach((l, i) => {
            const w = Math.max(100, W - 2 * t.space(2) - l.depth * indent);
            let parts = l.text ? ctx.text.wrap(l.text, st, w, MAX_WRAP_ROWS) : [];
            if (!parts.length) parts = [' '];
            // a new block at each top-level field, or when this one cannot take the line
            const head = l.depth === 0 && rows > 0 && /:( \(\d+\))?$/.test(l.text);
            if (!cur || head || (rows > 0 && rows + Math.min(parts.length, BLOCK_ROWS) > BLOCK_ROWS)) newBlock();
            const color = l.depth === 0 || /:( \(\d+\))?$/.test(l.text) ? t.colors.text : t.colors.textDim;
            parts.forEach((part, j) => {
                if (rows >= BLOCK_ROWS) newBlock();
                const key = 'rep:l' + i + (j ? '.' + j : '');
                const line = ui.Text({ key: key, text: part, style: st, color: color, maxLines: 1, width: w });
                cur.add(l.depth ? ui.Container({ key: 'rep:i' + i + (j ? '.' + j : ''), padding: [0, 0, 0, l.depth * indent] }).add(line) : line);
                rows += 1;
            });
        });
        return out;
    }

    scr.build = function (ctx) {
        const t = ctx.theme, W = kit.mainWidth(ctx) - 2 * t.space(4);
        const col = ui.Column({ key: 'rep:col', grow: 1, gap: t.space(1.5), padding: [t.space(2), t.space(4), 0, t.space(4)], align: 'stretch' });
        const moving = app.drive.moving();
        const btns = [];
        const p = m.preview, finished = ['sent', 'queued', 'rejected'].indexOf(m.phase) >= 0;
        if (!moving && !finished && p && p.relay === 'configured' && (m.phase === 'preview' || m.phase === 'sending')) {
            btns.push(kit.button(ctx, { key: 'rep:send', label: app.t(m.phase === 'sending' ? 'report.sending' : 'report.send'), variant: 'primary', disabled: m.phase === 'sending', onPress: send }));
        }
        if (!moving && m.phase === 'failed') btns.push(kit.button(ctx, { key: 'rep:retry', label: app.t('common.retry'), onPress: preview }));
        btns.push(kit.button(ctx, finished ? { key: 'rep:done', label: app.t('report.done'), variant: 'primary', onPress: () => app.host.back('button') }
            : { key: 'rep:cancel', label: app.t('common.cancel'), onPress: () => app.host.back('button') }));
        const row = ui.Row({ key: 'rep:buttons', gap: t.space(2), align: 'center' });
        btns.forEach(b => row.add(b));
        col.add(kit.header(ctx, 'rep:head', app.t('report.title'), [ui.Container({ key: 'rep:sp', grow: 1 }), row]));
        if (moving) {
            col.add(ui.Text({ key: 'rep:status', text: app.t('report.moving'), style: t.type.body, color: t.colors.warning, maxLines: 2, width: W }));
            return kit.frame(ctx, kit.sectionOf(ctx, scr), col);
        }
        const s = statusLine();
        col.add(ui.Text({ key: 'rep:status', text: s.text, style: t.type.body, color: s.tone === 'ok' ? t.colors.success : s.tone === 'warn' ? t.colors.warning : t.colors.textDim, maxLines: 2, width: W }));
        if (p) {
            let sum = app.t('report.summary', { size: app.fmt.size(p.bytes), core: p.logLines, ui: p.uiLines });
            if (p.truncated) sum += ' · ' + app.t('report.truncated');
            col.add(ui.Text({ key: 'rep:summary', text: sum, style: t.type.secondary, color: t.colors.textDim, width: W }));
            const sv = ui.ScrollView({ key: 'rep:body', direction: 'y', grow: 1, gap: t.space(1), padding: [0, 0, t.space(2), 0], align: 'stretch', focusScope: 'rep:body' });
            blocks(ctx, W).forEach(b => sv.add(b));
            col.add(sv);
        }
        return kit.frame(ctx, kit.sectionOf(ctx, scr), col);
    };
    return scr;
}

module.exports = { reportScreen: reportScreen, previewArgs: previewArgs, readableLines: readableLines, UI_LOG_BYTES: UI_LOG_BYTES };
