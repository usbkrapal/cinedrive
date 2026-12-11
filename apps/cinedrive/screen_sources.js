// SPDX-License-Identifier: MIT
'use strict';
// Sources picker (docs/CORE_API.md §6, §7): sources.find streams results from the user's parsers; the
// list shows the dubbing first (dub_text.js), then audio / verdict / quality / codec / HDR / size badges, seeders and the Source Selection Engine's
// verdict with its main reason (predictions from release titles: unverified on car). Sort modes:
// recommended (Core's rank), seeders, size, quality. A press runs playback.prepare:
//   - progress events while TorrServer fetches metadata (Отмена cancels the request); the dialog shows the
//     stage and its seconds, ticking once a second; 'opening' (Core waits for the player's session.open)
//     without a reply for OPEN_WATCHDOG_MS is canceled with the note «Плеер не ответил (session.open)»;
//   - consent_required: a keyed tracker link needs a one-time consent (ADR-0016);
//   - choose_file: the file picker; ready: the player screen with the one-use session. A screen that
//     cannot be opened (ui_build) leaves a note and a toast here; nothing stays half-open.
// autoplay (the next episode; not Смотреть since 0.1.4, nor a film whose release is gone): when the search ends, the
// source that goes on like the one just watched is played (args.like: the same release, or the same language and kind of
// dubbing; dub_text.pickLike); with none, the picker stays open with a note. Without args.like: the first source rated
// "ok" in rank order. «Русские» hides the sources without Russian sound; the status says how many. While the search runs,
// «Выбрать вручную» turns autoplay off; pressing a source does the same.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');
const D = require('./dub_text');
const { createCancelSource } = require('../../packages/networking/cancel_token');

const SORTS = ['rank', 'seeders', 'size', 'quality'];
const PARTIAL_REFRESH_MS = 250;      // search partials: at most 4 list rebuilds a second
// stage 'opening' without a playback.prepare reply: give up. Above Core's HANDOFF_MS (core_playback.js, 14 s), so
// Core's own retry and its error code come first (tied together in test/player_sessions.test.js)
const OPEN_WATCHDOG_MS = 16000;
const PREP_TICK_MS = 1000;           // the dialog's seconds
const MAX_ROWS = 120;
const DUB_W = 520;                    // the dubbing badge's text: a long studio name is cut
const RES_ORDER = { '2160p': 4, '1440p': 3, '1080p': 2, '720p': 1 };
const LEVEL_TONE = { ok: 'ok', warn: 'warn', unsupported: 'bad', unknown: 'neutral' };

/** Equal sources keep their order: Node 8's sort alone mixes them above 10 items. */
function sortSources(list, mode) {
    const by = {
        rank: (x, y) => x.rank - y.rank,
        seeders: (x, y) => (y.seeders || 0) - (x.seeders || 0) || x.rank - y.rank,
        size: (x, y) => (y.size || 0) - (x.size || 0) || x.rank - y.rank,
        quality: (x, y) => (RES_ORDER[y.quality.resolution] || 0) - (RES_ORDER[x.quality.resolution] || 0) || x.rank - y.rank
    }[mode] || ((x, y) => x.rank - y.rank);
    return list.map((s, i) => ({ s: s, i: i })).sort((a, b) => by(a.s, b.s) || a.i - b.i).map(x => x.s);
}
// one text per detail of this reason: the detail itself is the engine's word
const HEVC_TEXT = { setting: 'reason.hevc_gated', player: 'reason.hevc_gated.player', allowed: 'reason.hevc_gated.allowed' };
function reasonText(app, r) {
    if (r.code === 'hevc_gated') return app.t(HEVC_TEXT[r.detail] || HEVC_TEXT.setting);
    if (r.detail === 'transcode') return app.t('reason.' + r.code + '.transcode');     // ADR-0033: AC3, DTS ... play
    return app.t('reason.' + r.code) + (r.detail ? ' (' + r.detail + ')' : '');
}
const keyed = s => s.verdict.reasons.some(r => r.code === 'keyed_link');
/**
 * The first source the engine rates "ok", in rank order; one that needs a keyed-link consent only when no
 * other "ok" source exists (or the user gave the standing consent). null if none.
 */
function bestSource(list, keyedOk) {
    return firstOf(list.filter(s => s.verdict && s.verdict.level === 'ok'), keyedOk);
}
function firstOf(list, keyedOk) {
    const ok = sortSources(list, 'rank');
    return (keyedOk ? ok[0] : ok.filter(s => !keyed(s))[0] || ok[0]) || null;
}
/** The reason worth showing first: a block, then a minus, then a plus. */
function mainReason(v) {
    const r = (v && v.reasons) || [];
    return r.filter(x => x.severity === 'block')[0] || r.filter(x => x.severity === 'minus')[0] || r.filter(x => x.severity === 'plus')[0] || null;
}
function itemLabel(item) {
    if (item.tmdbType !== 'tv' || item.season === undefined) return '';
    return ' · S' + item.season + (item.episode !== undefined ? 'E' + item.episode : '');
}

/**
 * @param {{item: Object, title: string, year?: number, posterPath?: string, autoplay?: boolean, resume?: boolean, startMs?: number, details?: Object}} args
 *   startMs: go on from here (the player's release is gone), until a player opened; then resume decides
 *   movingPaused: the car drove in «Пауза» since the episode before ended (autoplay)
 *   like: what autoplay must match (dub_text.js); trackLang, tracksTold: handed on to the player
 */
function sourcesScreen(app, args) {
    // failure: the last playback.prepare failure, for «Сообщить разработчику» beside its note (ADR-0028)
    const m = { status: 'idle', providers: [], byId: new Map(), sort: 'rank', error: null, search: null, prep: null, consent: null, autoTried: false, note: '', failure: null, startMs: args.startMs,
        shown: [], played: null /* sourceId: the last one opened in the player */, back: null /* its row gets the focus when this screen is shown again */ };
    // focus starts in the list (never on the rail): the first source once one is listed; until then the sort
    // button (autofocus), from which the host moves to src:0 when it appears (the pick was automatic)
    const scr = { id: 'sources', initialFocus: 'src:0', model: m };
    let alive = true;           // false once the screen left the stack (onPop)
    // ADR-0020: what driving in «Пауза» came across, at the press or while the session is prepared (for an episode that
    // starts by itself: since the end of the one before), opens paused and waits for «Пуск»
    const stopped = () => app.drive.decision().audio === 'pause';
    let autoStopped = args.movingPaused === true || (!!args.autoplay && stopped());
    /** The row of this source (next: the one below it) gets the focus; rows may have moved since the press. */
    function focusRow(sourceId, next) {
        if (!alive || app.host.topScreen() !== scr) return;
        const i = m.shown.indexOf(sourceId);
        if (i >= 0) app.host.focus.focus('src:' + (next && i + 1 < m.shown.length ? i + 1 : i), 'restore');
    }
    /** The prepare (or consent) dialog is gone: the knob goes on from the row that was pressed. */
    function dialogDone(sourceId) { if (alive && app.host.topScreen() === scr) { app.host.refresh(scr); focusRow(sourceId); } }
    // partial results rebuild the whole list: at most PARTIAL_REFRESH_MS apart (<= 4 a second); the end of
    // the search and every user action still refresh at once
    let partialAt = -Infinity, partialTimer = null;
    function refreshPartial() {
        if (partialTimer) return;
        const wait = Math.max(0, partialAt + PARTIAL_REFRESH_MS - app.now());
        if (!wait) { partialAt = app.now(); U.refreshSoon(app, scr); return; }
        partialTimer = app.timers.setTimeout(() => {
            partialTimer = null;
            if (!alive) return;
            partialAt = app.now();
            U.refreshSoon(app, scr);
        }, wait);
    }
    function cancelPartial() { if (partialTimer) { app.timers.clearTimeout(partialTimer); partialTimer = null; } }
    // the prepare dialog's 1 s ticker (seconds on screen, the 'opening' watchdog); runs only while m.prep
    let prepTimer = null;
    function stopPrepTick() { if (prepTimer) { app.timers.clearInterval(prepTimer); prepTimer = null; } }
    function startPrepTick() {
        if (prepTimer) return;
        prepTimer = app.timers.setInterval(() => { try { prepTick(); } catch (e) { app.log.error('prepare tick: ' + (e && e.stack || e)); } }, PREP_TICK_MS);
        if (prepTimer && prepTimer.unref) prepTimer.unref();
    }
    function prepTick() {
        const p = m.prep;
        if (!p || !alive) { stopPrepTick(); return; }
        if (p.stage === 'opening' && app.now() - p.stageAt >= OPEN_WATCHDOG_MS) { openTimedOut(p); return; }
        const n = app.host.scene.find('src:prep:text');
        if (n) { n.set({ text: prepText() }); app.host.invalidate(); }
    }
    /** The player never answered Core's session.open: cancel, keep a note (and the report button) here. */
    function openTimedOut(p) {
        stopPrepTick();
        m.prep = null;                      // the canceled request's late answer is stale now
        p.cancel.cancel('watchdog');
        m.note = app.t('sources.openTimeout');
        // UNKNOWN (the player hung): the report button beside the note
        m.failure = { code: 'sources.playFailed:player_timeout', op: 'session.open', screen: 'sources', at: Date.now(), title: p.title, message: m.note, detail: 'opening ' + Math.round((app.now() - p.stageAt) / 1000) + ' s', known: false };
        app.log.warn('prepare: no session.open reply for ' + OPEN_WATCHDOG_MS + ' ms: canceled');
        app.toast(m.note, 4000);
        dialogDone(p.sourceId);
    }
    /** app.open of the player / file list threw: NavStack undid the push; say so here. */
    function handOffFailed(e, title) {
        app.log.error('open after prepare: ' + (e && e.stack || e));
        const err = { code: 'ui_build' };
        m.note = app.t('sources.playFailed', { err: kit.errorText(app, err) });
        m.failure = { code: 'sources.playFailed:ui_build', op: 'app.open', screen: 'sources', at: Date.now(), title: title, message: m.note, detail: String(e && e.message || e).slice(0, 200), known: false };
        app.toast(kit.errorText(app, err), 4000);
        U.refreshSoon(app, scr);
    }

    function find() {
        m.status = 'searching'; m.byId = new Map(); m.providers = []; m.error = null; m.note = ''; m.failure = null;
        const a = { tmdbType: args.item.tmdbType, tmdbId: args.item.tmdbId };
        if (args.item.season !== undefined) a.season = args.item.season;
        if (args.item.episode !== undefined) a.episode = args.item.episode;
        const s = app.core.findSources(a, {
            onPartial: ev => {
                ev.results.forEach(r => m.byId.set(r.sourceId, r));
                setProvider(ev.provider);
                refreshPartial();
            },
            onDone: ev => {
                cancelPartial();
                m.status = 'done';
                m.providers = ev.providers.slice();
                U.refreshSoon(app, scr);
                if (args.autoplay && !m.autoTried && !ev.canceled) {
                    m.autoTried = true;
                    const all = Array.from(m.byId.values()), keyedOk = !!(app.settings && app.settings['torrserver.keyedLinkConsent']);
                    const best = args.like ? D.pickLike(all, args.like, l => firstOf(l, keyedOk)) : bestSource(all, keyedOk);
                    if (best) play(best, undefined, undefined, true); else if (m.byId.size) m.note = app.t(args.like ? 'sources.likeNone' : 'sources.autoplayNone');
                }
            }
        });
        m.search = s;
        app.track(s.started.then(r => { m.providers = r.providers.slice(); U.refreshSoon(app, scr); }, e => { m.status = 'error'; m.error = e; m.errorAt = Date.now(); U.refreshSoon(app, scr); }));
        app.track(s.done.catch(() => {}));
        U.refreshSoon(app, scr);
    }
    function setProvider(p) {
        const i = m.providers.findIndex(x => x.providerId === p.providerId);
        if (i >= 0) m.providers[i] = p; else m.providers.push(p);
    }
    function stopSearch() { if (m.search) m.search.cancel(); }

    /** The torrent just watched has no other file for this episode: never start the same one again. */
    function sameFile(src, r) {
        const l = args.like;
        if (!l || src.sourceId !== l.sourceId || args.startMs !== undefined) return false;
        return r.status === 'choose_file' ? r.files.filter(f => f.isVideo).length < 2 : !!l.fileIndex && !!r.file && r.file.fileIndex === l.fileIndex;
    }
    /** playback.prepare; Core sends the session to the player; the UI opens it in the player screen. auto: not the user's
     *  pick; only then the track language chosen in the previous episode goes along. */
    function play(src, fileIndex, consent, auto) {
        if (m.prep) return;
        m.autoTried = true;     // a manual pick (or the automatic one) ends autoplay for this search
        m.failure = null;
        const cancel = createCancelSource();
        const prep = { sourceId: src.sourceId, stage: 'adding', percent: null, peers: null, cancel: cancel, startedAt: app.now(), stageAt: app.now(), title: '', stopped: stopped() || (auto === true && autoStopped) };
        m.prep = prep;
        // Back / the screen leaving only asks Core to cancel; a reply already on its way still arrives.
        // Such a late answer must not open the player (or the file list) the user walked away from.
        const stale = () => cancel.token.aborted || m.prep !== prep || !alive;
        const a = { sourceId: src.sourceId, item: args.item, title: (args.title + itemLabel(args.item)).slice(0, 512), consentKeyedLink: consent === true };
        if (fileIndex) a.fileIndex = fileIndex;
        if (args.posterPath) a.posterPath = args.posterPath;      // the car's media display (always since 0.1.7)
        if (m.startMs !== undefined) a.startMs = m.startMs; else if (!args.resume) a.startMs = 0;
        prep.title = a.title;
        U.refreshSoon(app, scr);
        startPrepTick();
        // the hand-off can never leave the dialog or a half-pushed screen (try/catch below, NavStack undo).
        // It is tracked through app.call (app.track): its reply handlers run synchronously right after the
        // tracker's own, before idle() resolves; an outer app.track would add nothing but would hang the
        // tests that replace app.call with an untracked deferred reply.
        app.call('playback.prepare', a, { signal: cancel.token }).then(r => {
            const late = stale();
            if (m.prep === prep) { m.prep = null; dialogDone(src.sourceId); }
            if (late) return;
            if (auto && !fileIndex && sameFile(src, r)) { m.note = app.t('sources.noNextFile'); U.refreshSoon(app, scr); return; }
            try {
                if (r.status === 'choose_file') {
                    app.open('files', { files: r.files, title: args.title, onPick: idx => { autoStopped = false; play(src, idx, consent, auto); } });
                    m.back = src.sourceId;
                    return;
                }
                app.open('player', { session: r.session, startMs: r.startMs, expiresInMs: r.expiresInMs, file: r.file, item: args.item, title: args.title, posterPath: args.posterPath, year: args.year, sourceId: src.sourceId, release: r.release, relayRun: r.relayRun, source: { title: src.title, tracker: src.tracker, dub: src.dub }, trackLang: auto ? args.trackLang : undefined, tracksTold: args.tracksTold, details: args.details, consent: consent === true, movingPaused: prep.stopped, onLeave: left });
                m.startMs = undefined;
                m.played = m.back = src.sourceId;
            } catch (e) { handOffFailed(e, a.title); }
        }, e => {
            const late = stale();
            const mine = m.prep === prep;
            if (mine) m.prep = null;
            if (!alive) return;
            if (late) { if (mine) dialogDone(src.sourceId); return; }
            if (e && e.code === 'consent_required') { m.consent = { src: src, fileIndex: fileIndex, auto: auto }; U.refreshSoon(app, scr); return; }
            if (e && e.code !== 'canceled') {
                // kept above the list too: the 4 s toast alone was easy to miss on the car
                m.note = app.t('sources.playFailed', { err: kit.errorText(app, e) });
                // the error rule: a KNOWN error is the note alone; an UNKNOWN one also gets «Сообщить разработчику»
                const info = kit.errorInfo(app, e);
                m.failure = { code: 'sources.playFailed:' + info.code, cause: e.cause, op: 'playback.prepare', screen: 'sources', at: Date.now(), title: a.title, message: m.note, detail: e.detail, known: info.known };
                app.toast(kit.errorText(app, e), 4000);
            }
            dialogDone(src.sourceId);
        });
    }
    scr.play = play;
    const goOn = ms => { m.startMs = ms; m.note = ms > 0 ? app.t('sources.continueAt', { time: app.fmt.time(ms) }) : ''; };
    /** The player opened from here has closed at ms: the source chosen next goes on there («Продолжать с места остановки» off: as at first). */
    function left(ms, ran) {
        m.note = ''; m.failure = null;
        // a film that never ran has no newer place than the one Core saved (resume)
        if (ran ? !(app.settings && app.settings['player.resume'] === false) : !args.resume) goOn(ms);
    }
    /** The player's «Найти другую озвучку» came back here: the source chosen next goes on from ms (0: from the start). */
    scr.continueAt = ms => { goOn(ms); m.autoTried = true; m.failure = null; app.host.refresh(scr); if (m.played) focusRow(m.played, true); };
    /** Смотреть is waiting for the search to end to start the best source by itself. */
    function autoPending() { return !!args.autoplay && !m.autoTried && (m.status === 'searching' || m.status === 'idle'); }
    function manual() { m.autoTried = true; m.note = ''; app.host.refresh(scr); }
    scr.manual = manual;
    scr.find = find;
    scr.onShow = () => { const id = m.back; m.back = null; if (m.status === 'idle') find(); else if (id) focusRow(id); };
    const consentOff = () => { const c = m.consent; m.consent = null; dialogDone(c.src.sourceId); };
    scr.onBack = () => {
        if (m.consent) { consentOff(); return true; }
        if (m.prep) { m.prep.cancel.cancel('back'); return true; }
        return false;
    };
    scr.onPop = () => { alive = false; cancelPartial(); stopPrepTick(); stopSearch(); if (m.prep) m.prep.cancel.cancel('closed'); };
    app.core.on('playback.progress', onProgress);
    const prevPop = scr.onPop;
    scr.onPop = () => { app.core.removeListener('playback.progress', onProgress); prevPop(); };
    U.listen(app, scr, 'drive', () => { if (!stopped()) return; autoStopped = true; if (m.prep) m.prep.stopped = true; });
    function onProgress(ev) {
        if (!m.prep || ev.sourceId !== m.prep.sourceId) return;
        // the seconds count per stage; the ticker restarts with it so whole seconds (and the watchdog) land on time
        if (ev.stage !== m.prep.stage) { m.prep.stageAt = app.now(); stopPrepTick(); startPrepTick(); }
        m.prep.stage = ev.stage; m.prep.percent = ev.percent; m.prep.peers = ev.peers;
        const n = app.host.scene.find('src:prep:text');
        if (n) { n.set({ text: prepText() }); app.host.invalidate(); }
    }
    function prepText() {
        const p = m.prep;
        if (!p) return '';
        // «Открытие… 4 с», «Предзагрузка… 10% · пиры: 457 · 12 с»
        let s = app.t('prepare.' + p.stage);
        if (p.percent != null) s += ' ' + Math.round(p.percent) + '%';
        if (p.peers != null) s += ' · ' + app.t('prepare.peers', { n: p.peers });
        const secs = Math.max(0, Math.floor((app.now() - p.stageAt) / 1000));
        return s + (p.percent != null || p.peers != null ? ' · ' : ' ') + app.t('prepare.elapsed', { n: secs });
    }

    function sourceRow(ctx, s, i) {
        const t = ctx.theme, key = 'src:' + i, W = kit.mainWidth(ctx) - 2 * t.space(4);
        const b = ui.Button({ key: key, variant: 'secondary', radius: t.radius.md, direction: 'column', align: 'stretch', justify: 'start', padding: [t.space(1.5), t.space(3)], gap: t.space(1), onPress: () => play(s) }, t);
        b.add(ui.Text({ key: key + ':title', text: s.title, style: t.type.secondary, color: t.colors.text, maxLines: 2, width: W - t.space(6) }));
        // as many badges as fit; the rest go to a second line
        const gap = t.space(1), room = W - t.space(6), textW = n => Math.ceil(ctx.text.measure(n.children[0].props.text, t.type.secondary)) + 2 * t.space(1.5);
        const lines = [ui.Row({ key: key + ':badges', gap: gap, align: 'center' })];
        let used = 0;
        const badges = { add(n) {
            const w = textW(n);
            if (used + w > room) { lines.push(ui.Row({ key: key + ':badges' + (lines.length + 1), gap: gap, align: 'center' })); used = 0; }
            lines[lines.length - 1].add(n);
            used += w + gap;
        } };
        const v = s.verdict || { level: 'unknown' };
        // the wanted language in blue, another one or none stated on a dark plate (a neutral badge vanishes on the row)
        const dub = ui.Badge(key + ':dub', ctx.text.ellipsize(D.dubText(app, s.dub), t.type.secondary, DUB_W), v.reasons && v.reasons.some(r => r.code === 'lang_match') ? 'accent' : 'neutral', t);
        if (dub.props.background === t.colors.surfaceHigh) { dub.props.background = t.colors.bg; dub.children[0].props.color = s.dub && (s.dub.langs.length || s.dub.original) ? t.colors.text : t.colors.textDim; }
        badges.add(dub);
        const sound = D.soundText(app, s.acodec, v);
        if (sound) badges.add(ui.Badge(key + ':ac', sound.text, sound.ok ? 'ok' : 'bad', t));
        badges.add(ui.Badge(key + ':verdict', app.t('sources.level.' + v.level), LEVEL_TONE[v.level] || 'neutral', t));
        if (s.quality.resolution) badges.add(ui.Badge(key + ':res', s.quality.resolution, 'neutral', t));
        if (s.vcodec) badges.add(ui.Badge(key + ':vc', s.vcodec.toUpperCase(), 'neutral', t));
        if (s.quality.hdr) badges.add(ui.Badge(key + ':hdr', s.quality.hdr, 'warn', t));
        const size = s.sizeText || (s.size ? app.fmt.size(s.size) : '');
        if (size) badges.add(ui.Badge(key + ':size', size, 'neutral', t));
        if (s.sourceId === m.played) badges.add(ui.Badge(key + ':played', app.t('sources.played'), 'accent', t));
        lines.forEach(l => b.add(l));
        const r = mainReason(v), last = ui.Row({ key: key + ':last', gap: t.space(2), align: 'center' });
        last.add(ui.Text({ key: key + ':seed', text: app.t('sources.seeders', { n: s.seeders || 0 }), style: t.type.secondary, color: s.seeders ? t.colors.text : t.colors.danger }));
        if (r) last.add(ui.Text({ key: key + ':reason', text: reasonText(app, r), style: t.type.secondary, color: r.severity === 'block' ? t.colors.danger : r.severity === 'minus' ? t.colors.warning : t.colors.success }));
        last.add(ui.Text({ key: key + ':tracker', text: s.tracker, style: t.type.secondary, color: t.colors.textDim, shrink: 1 }));
        return b.add(last);
    }

    /** The failure to offer «Сообщить разработчику» for: an UNKNOWN one only (the error rule); null otherwise. */
    function reportFailure() {
        if (m.failure) return m.failure.known === false ? strip(m.failure) : null;
        if (m.status !== 'error' || !m.error) return providerFailure();
        const info = kit.errorInfo(app, m.error);
        if (info.known) return null;
        return { code: 'sources.findFailed:' + info.code, cause: m.error.cause, op: 'sources.find', screen: 'sources', at: m.errorAt || Date.now(), title: (args.title + itemLabel(args.item)).slice(0, 512), message: info.text, detail: m.error.detail };
    }
    /** A provider chip that shows an UNKNOWN error («Парсер: Неизвестная ошибка: too_large»): the report button
     *  goes beside the head row for the first such provider (chips are persistent UI, the error rule). */
    function providerFailure() {
        const p = (m.providers || []).filter(x => x.status === 'error' && x.error && !kit.errorInfo(app, { code: x.error, detail: 'parser:' + x.providerId }).known)[0];
        if (!p) return null;
        const info = kit.errorInfo(app, { code: p.error, detail: 'parser:' + p.providerId });
        return { code: 'sources.providerFailed:' + info.code, op: 'sources.find', screen: 'sources', at: m.errorAt || Date.now(), title: (args.title + itemLabel(args.item)).slice(0, 512),
            message: (p.name || p.type || '') + ': ' + info.text, detail: ('parser:' + p.providerId + (p.type ? ' ' + p.type : '')).slice(0, 200) };
    }
    const strip = f => { const x = Object.assign({}, f); delete x.known; return x; };
    scr.reportFailure = reportFailure;

    scr.build = function (ctx) {
        const t = ctx.theme;
        const pg = kit.page(ctx, 'src:page', { gap: t.space(2) });
        pg.add(kit.header(ctx, 'src:hdr', null, [kit.heading(ctx, 'src:title', app.t('sources.title', { title: args.title + itemLabel(args.item) }))]));
        const head = ui.Row({ key: 'src:head', gap: t.space(1.5), align: 'center', focusScope: 'src:head' });
        head.add(ui.Button({ key: 'src:sort', autofocus: true, label: app.t('sources.sort', { name: app.t('sources.sort.' + m.sort) }), variant: 'secondary', onPress: () => {
            m.sort = SORTS[(SORTS.indexOf(m.sort) + 1) % SORTS.length];
            // a pressed button is the user's choice: results arriving later must not move focus to src:0
            // (the next press would start a source; the host only moves an automatic 'ensure' pick)
            app.host.focus.focus('src:sort', 'press');
            app.host.refresh(scr);
        } }, t));
        const all = sortSources(Array.from(m.byId.values()), m.sort), russian = all.filter(D.isRussian);
        head.add(ui.Button({ key: 'src:ru', label: app.t('sources.russian', { n: russian.length }), variant: app.onlyRussian ? 'primary' : 'secondary', onPress: () => {
            app.onlyRussian = !app.onlyRussian;             // kept for the next films until the app restarts
            app.host.focus.focus('src:ru', 'press');
            app.host.refresh(scr);
        } }, t));
        if (autoPending()) head.add(ui.Button({ key: 'src:manual', label: app.t('sources.manual'), variant: 'secondary', onPress: manual }, t));
        if (m.status === 'searching') head.add(ui.Button({ key: 'src:stop', label: app.t('sources.stop'), variant: 'secondary', onPress: stopSearch }, t));
        else if (m.status !== 'idle') head.add(ui.Button({ key: 'src:again', label: app.t('common.retry'), variant: 'secondary', onPress: find }, t));
        // the failure note stays above the list; for an UNKNOWN error the report button beside it (not on the
        // short toast), or the dim reason it is not offered; a search that could not start likewise
        const failure = reportFailure();
        if (failure && !m.prep) head.add(kit.reportControl(ctx, 'src:report', () => ({ kind: 'error', origin: 'sources', error: failure })));
        pg.add(head);
        // provider chips on their own line(s) below the buttons: wrapped to the column, long names truncated
        const chips = m.providers.map((p, i) => ({
            key: 'src:prov' + i,
            // an error says which (auth, DNS, ... or «Неизвестная ошибка: code»), not a bare «ошибка»
            text: (p.name || p.type) + ': ' + (p.status === 'ok' ? app.t('sources.provider.ok', { n: p.count })
                : p.status === 'error' && p.error ? kit.errorText(app, { code: p.error, detail: 'parser:' + p.providerId }) : app.t('sources.provider.' + p.status)),
            tone: p.status === 'ok' ? 'ok' : p.status === 'pending' || p.status === 'empty' ? 'neutral' : 'bad'
        }));
        if (chips.length) pg.add(kit.chipRows(ctx, 'src:provs', chips, kit.mainWidth(ctx) - 2 * t.space(4)));
        const fits = app.onlyRussian ? russian : all, list = fits.slice(0, MAX_ROWS);
        const hidden = (all.length > fits.length ? ' · ' + app.t('sources.hiddenRu', { n: all.length - fits.length }) : '') + (fits.length > list.length ? ' · ' + app.t('sources.hiddenMax', { n: fits.length - list.length, max: MAX_ROWS }) : '');
        const found = app.t('sources.found', { n: all.length }) + hidden;
        const status = m.status === 'searching' ? app.t('sources.searching') + ' ' + found
            : m.status === 'error' ? kit.errorText(app, m.error) : all.length ? found : app.t('sources.none');
        const note = m.note || (autoPending() ? app.t(args.like ? 'sources.likePending' : 'sources.autoplayPending') : '');
        pg.add(ui.Text({ key: 'src:status', text: (note ? note + ' · ' : '') + status, style: t.type.secondary, color: m.status === 'error' || m.note ? t.colors.warning : t.colors.textDim, maxLines: 3, width: kit.mainWidth(ctx) - 2 * t.space(4) }));
        const col = ui.Column({ key: 'src:list', gap: t.space(1.5), align: 'stretch', focusScope: 'src:list' });
        m.shown = list.map(s => s.sourceId);
        list.forEach((s, i) => col.add(sourceRow(ctx, s, i)));
        pg.add(col);
        if (list.length) pg.add(ui.Text({ key: 'src:note', text: app.t('sources.unverified'), style: t.type.secondary, color: t.colors.textDim }));
        const layers = [];
        if (m.prep) layers.push(kit.dialog(ctx, 'src:prep', args.title + itemLabel(args.item), prepText(), [{ key: 'src:prep:cancel', label: app.t('common.cancel'), onPress: () => { if (m.prep) m.prep.cancel.cancel('user'); } }]));
        if (m.consent) {
            const c = m.consent;
            layers.push(kit.dialog(ctx, 'src:consent', app.t('consent.keyed.title'), app.t('consent.keyed.text'), [
                { key: 'src:consent:allow', label: app.t('consent.keyed.allow'), variant: 'primary', onPress: () => { m.consent = null; autoStopped = false; play(c.src, c.fileIndex, true, c.auto); } },
                { key: 'src:consent:cancel', label: app.t('common.cancel'), onPress: consentOff }]));
        }
        return kit.frame(ctx, kit.sectionOf(ctx, scr), pg, layers);
    };
    return scr;
}

/** "S01E2" < "S01E10": compares runs of digits as numbers, the rest case-insensitively. */
function naturalCompare(a, b) {
    const re = /(\d+)|(\D+)/g, x = String(a).toLowerCase().match(re) || [], y = String(b).toLowerCase().match(re) || [];
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
        if (x[i] === y[i]) continue;
        const nx = /^\d/.test(x[i]), ny = /^\d/.test(y[i]);
        if (nx && ny) return (+x[i] - +y[i]) || (x[i].length - y[i].length);
        return x[i] < y[i] ? -1 : 1;
    }
    return x.length - y.length;
}
/** Videos first, each group in natural name order (episode 2 before episode 10). */
function sortFiles(files) {
    return files.slice().sort((a, b) => (b.isVideo - a.isVideo) || naturalCompare(a.name, b.name) || a.fileIndex - b.fileIndex);
}
/** The file name without its folders (the release folder repeats on every row). */
function baseName(name) { const s = String(name); const i = s.lastIndexOf('/'); return i >= 0 && i < s.length - 1 ? s.slice(i + 1) : s; }

/** File picker for a torrent with several videos (playback.prepare -> choose_file). */
function filesScreen(app, args) {
    // focus on the first playable file (the list, never the rail)
    const files = sortFiles(args.files), first = files.filter(f => f.isVideo)[0];
    const scr = { id: 'files', initialFocus: first ? 'files:f' + first.fileIndex : 'hdr:back' };
    scr.build = function (ctx) {
        const t = ctx.theme, pg = kit.page(ctx, 'files:page', { gap: t.space(2) });
        pg.add(kit.header(ctx, 'files:hdr', null, [kit.heading(ctx, 'files:title', app.t('prepare.chooseFile'))]));
        const col = ui.Column({ key: 'files:list', gap: t.space(1), align: 'stretch', focusScope: 'files:list' });
        files.forEach(f => col.add(kit.choiceRow(ctx, 'files:f' + f.fileIndex, baseName(f.name), app.fmt.size(f.size), () => { app.host.back('picked'); args.onPick(f.fileIndex); }, { disabled: !f.isVideo })));
        pg.add(col);
        return kit.frame(ctx, kit.sectionOf(ctx, scr), pg);
    };
    return scr;
}

module.exports = { PARTIAL_REFRESH_MS: PARTIAL_REFRESH_MS, OPEN_WATCHDOG_MS: OPEN_WATCHDOG_MS, sourcesScreen: sourcesScreen, filesScreen: filesScreen, sortSources: sortSources, sortFiles: sortFiles, naturalCompare: naturalCompare, baseName: baseName, bestSource: bestSource, mainReason: mainReason };
