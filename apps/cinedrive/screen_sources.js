// SPDX-License-Identifier: MIT
'use strict';
// Sources picker (docs/CORE_API.md §6, §7): sources.find streams results from the user's parsers; the
// list shows quality / codec / HDR / audio / size / seeders badges and the Source Selection Engine's
// verdict with its main reason (predictions from release titles: unverified on car). Sort modes:
// recommended (Core's rank), seeders, size, quality. A press runs playback.prepare:
//   - progress events while TorrServer fetches metadata (Отмена cancels the request);
//   - consent_required: a keyed tracker link needs a one-time consent (ADR-0016);
//   - choose_file: the file picker; ready: the player screen with the one-use session.
// autoplay (Смотреть / an episode): when the search ends, the first source rated "ok" in rank order is
// played; with none, the picker stays open with a note.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');
const { createCancelSource } = require('../../packages/networking/cancel_token');

const SORTS = ['rank', 'seeders', 'size', 'quality'];
const RES_ORDER = { '2160p': 4, '1440p': 3, '1080p': 2, '720p': 1 };
const LEVEL_TONE = { ok: 'ok', warn: 'warn', unsupported: 'bad', unknown: 'neutral' };

function sortSources(list, mode) {
    const a = list.slice();
    const by = {
        rank: (x, y) => x.rank - y.rank,
        seeders: (x, y) => (y.seeders || 0) - (x.seeders || 0) || x.rank - y.rank,
        size: (x, y) => (y.size || 0) - (x.size || 0) || x.rank - y.rank,
        quality: (x, y) => (RES_ORDER[y.quality.resolution] || 0) - (RES_ORDER[x.quality.resolution] || 0) || x.rank - y.rank
    }[mode] || ((x, y) => x.rank - y.rank);
    return a.sort(by);
}
const keyed = s => s.verdict.reasons.some(r => r.code === 'keyed_link');
/**
 * The first source the engine rates "ok", in rank order; one that needs a keyed-link consent only when no
 * other "ok" source exists (or the user gave the standing consent). null if none.
 */
function bestSource(list, keyedOk) {
    const ok = sortSources(list.filter(s => s.verdict && s.verdict.level === 'ok'), 'rank');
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
 * @param {{item: Object, title: string, year?: number, posterPath?: string, autoplay?: boolean, resume?: boolean, details?: Object}} args
 */
function sourcesScreen(app, args) {
    const m = { status: 'idle', providers: [], byId: new Map(), sort: 'rank', error: null, search: null, prep: null, consent: null, autoTried: false, note: '' };
    // focus starts in the list (never on the rail): the first source once one is listed; until then the sort
    // button (autofocus), from which the host moves to src:0 when it appears (the pick was automatic)
    const scr = { id: 'sources', initialFocus: 'src:0', model: m };
    let alive = true;           // false once the screen left the stack (onPop)

    function find() {
        m.status = 'searching'; m.byId = new Map(); m.providers = []; m.error = null; m.note = '';
        const a = { tmdbType: args.item.tmdbType, tmdbId: args.item.tmdbId };
        if (args.item.season !== undefined) a.season = args.item.season;
        if (args.item.episode !== undefined) a.episode = args.item.episode;
        const s = app.core.findSources(a, {
            onPartial: ev => {
                ev.results.forEach(r => m.byId.set(r.sourceId, r));
                setProvider(ev.provider);
                U.refreshSoon(app, scr);
            },
            onDone: ev => {
                m.status = 'done';
                m.providers = ev.providers.slice();
                U.refreshSoon(app, scr);
                if (args.autoplay && !m.autoTried && !ev.canceled) {
                    m.autoTried = true;
                    const best = bestSource(Array.from(m.byId.values()), !!(app.settings && app.settings['torrserver.keyedLinkConsent']));
                    if (best) play(best); else if (m.byId.size) m.note = app.t('sources.autoplayNone');
                }
            }
        });
        m.search = s;
        app.track(s.started.then(r => { m.providers = r.providers.slice(); U.refreshSoon(app, scr); }, e => { m.status = 'error'; m.error = e; U.refreshSoon(app, scr); }));
        app.track(s.done.catch(() => {}));
        U.refreshSoon(app, scr);
    }
    function setProvider(p) {
        const i = m.providers.findIndex(x => x.providerId === p.providerId);
        if (i >= 0) m.providers[i] = p; else m.providers.push(p);
    }
    function stopSearch() { if (m.search) m.search.cancel(); }

    /** playback.prepare; Core sends the session to the player; the UI opens it in the player screen. */
    function play(src, fileIndex, consent) {
        if (m.prep) return;
        const cancel = createCancelSource();
        const prep = { sourceId: src.sourceId, stage: 'adding', percent: null, peers: null, cancel: cancel };
        m.prep = prep;
        // Back / the screen leaving only asks Core to cancel; a reply already on its way still arrives.
        // Such a late answer must not open the player (or the file list) the user walked away from.
        const stale = () => cancel.token.aborted || m.prep !== prep || !alive;
        const a = { sourceId: src.sourceId, item: args.item, title: (args.title + itemLabel(args.item)).slice(0, 512), consentKeyedLink: consent === true };
        if (fileIndex) a.fileIndex = fileIndex;
        if (!args.resume) a.startMs = 0;
        U.refreshSoon(app, scr);
        app.call('playback.prepare', a, { signal: cancel.token }).then(r => {
            const late = stale();
            if (m.prep === prep) m.prep = null;
            if (alive) U.refreshSoon(app, scr);
            if (late) return;
            if (r.status === 'choose_file') {
                app.open('files', { files: r.files, title: args.title, onPick: idx => play(src, idx, consent) });
                return;
            }
            app.open('player', { session: r.session, startMs: r.startMs, expiresInMs: r.expiresInMs, file: r.file, item: args.item, title: args.title, posterPath: args.posterPath, year: args.year, sourceId: src.sourceId, details: args.details, consent: consent === true });
        }, e => {
            const late = stale();
            if (m.prep === prep) m.prep = null;
            if (!alive) return;
            if (late) { U.refreshSoon(app, scr); return; }
            if (e && e.code === 'consent_required') { m.consent = { src: src, fileIndex: fileIndex }; U.refreshSoon(app, scr); return; }
            if (e && e.code !== 'canceled') app.toast(kit.errorText(app, e), 4000);
            U.refreshSoon(app, scr);
        });
    }
    scr.play = play;
    scr.find = find;
    scr.onShow = () => { if (m.status === 'idle') find(); };
    scr.onBack = () => {
        if (m.consent) { m.consent = null; app.host.refresh(scr); return true; }
        if (m.prep) { m.prep.cancel.cancel('back'); return true; }
        return false;
    };
    scr.onPop = () => { alive = false; stopSearch(); if (m.prep) m.prep.cancel.cancel('closed'); };
    app.core.on('playback.progress', onProgress);
    const prevPop = scr.onPop;
    scr.onPop = () => { app.core.removeListener('playback.progress', onProgress); prevPop(); };
    function onProgress(ev) {
        if (!m.prep || ev.sourceId !== m.prep.sourceId) return;
        m.prep.stage = ev.stage; m.prep.percent = ev.percent; m.prep.peers = ev.peers;
        const n = app.host.scene.find('src:prep:text');
        if (n) { n.set({ text: prepText() }); app.host.invalidate(); }
    }
    function prepText() {
        const p = m.prep;
        if (!p) return '';
        let s = app.t('prepare.' + p.stage);
        if (p.percent != null) s += ' ' + Math.round(p.percent) + '%';
        if (p.peers != null) s += ' · ' + app.t('prepare.peers', { n: p.peers });
        return s;
    }

    function sourceRow(ctx, s, i) {
        const t = ctx.theme, key = 'src:' + i, W = kit.mainWidth(ctx) - 2 * t.space(4);
        const b = ui.Button({ key: key, variant: 'secondary', radius: t.radius.md, direction: 'column', align: 'stretch', justify: 'start', padding: [t.space(1.5), t.space(3)], gap: t.space(1), onPress: () => play(s) }, t);
        b.add(ui.Text({ key: key + ':title', text: s.title, style: t.type.secondary, color: t.colors.text, maxLines: 2, width: W - t.space(6) }));
        const badges = ui.Row({ key: key + ':badges', gap: t.space(1), align: 'center' });
        const v = s.verdict || { level: 'unknown' };
        badges.add(ui.Badge(key + ':verdict', app.t('sources.level.' + v.level), LEVEL_TONE[v.level] || 'neutral', t));
        if (s.quality.resolution) badges.add(ui.Badge(key + ':res', s.quality.resolution, 'accent', t));
        if (s.vcodec) badges.add(ui.Badge(key + ':vc', s.vcodec.toUpperCase(), 'neutral', t));
        if (s.quality.hdr) badges.add(ui.Badge(key + ':hdr', s.quality.hdr, 'warn', t));
        if (s.acodec && s.acodec.length) badges.add(ui.Badge(key + ':ac', s.acodec.slice(0, 2).join('/').toUpperCase(), 'neutral', t));
        const size = s.sizeText || (s.size ? app.fmt.size(s.size) : '');
        if (size) badges.add(ui.Badge(key + ':size', size, 'neutral', t));
        badges.add(ui.Badge(key + ':seed', app.t('sources.seeders', { n: s.seeders || 0 }), s.seeders ? 'neutral' : 'bad', t));
        badges.add(ui.Text({ key: key + ':tracker', text: s.tracker, style: t.type.secondary, color: t.colors.textDim }));
        b.add(badges);
        const r = mainReason(v);
        if (r) b.add(ui.Text({ key: key + ':reason', text: app.t('reason.' + r.code) + (r.detail ? ' (' + r.detail + ')' : ''), style: t.type.secondary, color: r.severity === 'block' ? t.colors.danger : r.severity === 'minus' ? t.colors.warning : t.colors.success }));
        return b;
    }

    scr.build = function (ctx) {
        const t = ctx.theme;
        const pg = kit.page(ctx, 'src:page', { gap: t.space(2) });
        pg.add(kit.heading(ctx, 'src:title', app.t('sources.title', { title: args.title + itemLabel(args.item) })));
        const head = ui.Row({ key: 'src:head', gap: t.space(1.5), align: 'center', focusScope: 'src:head' });
        head.add(ui.Button({ key: 'src:sort', autofocus: true, label: app.t('sources.sort', { name: app.t('sources.sort.' + m.sort) }), variant: 'secondary', onPress: () => {
            m.sort = SORTS[(SORTS.indexOf(m.sort) + 1) % SORTS.length];
            // a pressed button is the user's choice: results arriving later must not move focus to src:0
            // (the next press would start a source; the host only moves an automatic 'ensure' pick)
            app.host.focus.focus('src:sort', 'press');
            app.host.refresh(scr);
        } }, t));
        if (m.status === 'searching') head.add(ui.Button({ key: 'src:stop', label: app.t('sources.stop'), variant: 'secondary', onPress: stopSearch }, t));
        else if (m.status !== 'idle') head.add(ui.Button({ key: 'src:again', label: app.t('common.retry'), variant: 'secondary', onPress: find }, t));
        pg.add(head);
        // provider chips on their own line(s) below the buttons: wrapped to the column, long names truncated
        const chips = m.providers.map((p, i) => ({
            key: 'src:prov' + i,
            text: (p.name || p.type) + ': ' + (p.status === 'ok' ? app.t('sources.provider.ok', { n: p.count }) : app.t('sources.provider.' + p.status)),
            tone: p.status === 'ok' ? 'ok' : p.status === 'pending' || p.status === 'empty' ? 'neutral' : 'bad'
        }));
        if (chips.length) pg.add(kit.chipRows(ctx, 'src:provs', chips, kit.mainWidth(ctx) - 2 * t.space(4)));
        const list = sortSources(Array.from(m.byId.values()), m.sort);
        const status = m.status === 'searching' ? app.t('sources.searching') + ' ' + app.t('sources.found', { n: list.length })
            : m.status === 'error' ? kit.errorText(app, m.error) : list.length ? app.t('sources.found', { n: list.length }) : app.t('sources.none');
        pg.add(ui.Text({ key: 'src:status', text: (m.note ? m.note + ' · ' : '') + status, style: t.type.secondary, color: m.status === 'error' || m.note ? t.colors.warning : t.colors.textDim }));
        const col = ui.Column({ key: 'src:list', gap: t.space(1.5), align: 'stretch', focusScope: 'src:list' });
        list.slice(0, 120).forEach((s, i) => col.add(sourceRow(ctx, s, i)));
        pg.add(col);
        if (list.length) pg.add(ui.Text({ key: 'src:note', text: app.t('sources.unverified'), style: t.type.secondary, color: t.colors.textDim }));
        const layers = [];
        if (m.prep) layers.push(kit.dialog(ctx, 'src:prep', args.title + itemLabel(args.item), prepText(), [{ key: 'src:prep:cancel', label: app.t('common.cancel'), onPress: () => { if (m.prep) m.prep.cancel.cancel('user'); } }]));
        if (m.consent) {
            const c = m.consent;
            layers.push(kit.dialog(ctx, 'src:consent', app.t('consent.keyed.title'), app.t('consent.keyed.text'), [
                { key: 'src:consent:allow', label: app.t('consent.keyed.allow'), variant: 'primary', onPress: () => { m.consent = null; play(c.src, c.fileIndex, true); } },
                { key: 'src:consent:cancel', label: app.t('common.cancel'), onPress: () => { m.consent = null; app.host.refresh(scr); } }]));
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
    const scr = { id: 'files', initialFocus: first ? 'files:f' + first.fileIndex : 'files:back' };
    scr.build = function (ctx) {
        const t = ctx.theme, pg = kit.page(ctx, 'files:page', { gap: t.space(2) });
        pg.add(kit.heading(ctx, 'files:title', app.t('prepare.chooseFile')));
        const col = ui.Column({ key: 'files:list', gap: t.space(1), align: 'stretch', focusScope: 'files:list' });
        files.forEach(f => col.add(kit.choiceRow(ctx, 'files:f' + f.fileIndex, baseName(f.name), app.fmt.size(f.size), () => { app.host.back('picked'); args.onPick(f.fileIndex); }, { disabled: !f.isVideo })));
        pg.add(col);
        pg.add(kit.buttonRow(ctx, 'files:buttons', [{ key: 'files:back', label: app.t('common.back'), onPress: () => app.host.back('button') }]));
        return kit.frame(ctx, kit.sectionOf(ctx, scr), pg);
    };
    return scr;
}

module.exports = { sourcesScreen: sourcesScreen, filesScreen: filesScreen, sortSources: sortSources, sortFiles: sortFiles, naturalCompare: naturalCompare, baseName: baseName, bestSource: bestSource, mainReason: mainReason };
