// SPDX-License-Identifier: MIT
'use strict';
// Details of a movie or a series (catalog.details), and a person (catalog.person).
//   Movie: backdrop, poster, meta, overview, Смотреть (from the start) / Продолжить (saved position) /
//          Источники (the picker) / В закладки, cast row, similar row.
//   Series: the same plus a season selector and the season's episodes (catalog.season, 40 at a time)
//          with saved progress; an episode press opens its list of sources, and the episode goes on from its saved place.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');

const EP_PAGE = 40;

function detailsScreen(app, args) {
    const m = { d: { status: 'idle' }, season: null, eps: { status: 'idle', list: [], total: 0 }, bookmarked: false, autoDone: false };
    const scr = { id: 'details:' + args.tmdbType + ':' + args.tmdbId, initialFocus: 'det:watch' };

    function load() {
        return U.load(app, scr, m.d, 'catalog.details', { tmdbType: args.tmdbType, tmdbId: args.tmdbId }, { keep: true, onData: d => {
            m.bookmarked = d.bookmarked;
            if (d.tmdbType === 'tv' && d.seasons && d.seasons.length && m.season === null) {
                const regular = d.seasons.filter(s => s.season > 0);
                m.season = d.lastEpisode ? d.lastEpisode.season : (regular[0] || d.seasons[0]).season;
                loadSeason(0);
            }
            if (args.autoWatch && !m.autoDone) { m.autoDone = true; app.timers.setTimeout(() => watch(true), 0); }
        } });
    }
    function loadSeason(offset) {
        const season = m.season;
        if (!offset) { m.eps = { status: 'loading', list: [], total: 0 }; }
        return app.call('catalog.season', { tmdbId: args.tmdbId, season: season, offset: offset, limit: EP_PAGE }).then(r => {
            if (m.season !== season) return;
            m.eps = { status: 'ok', list: offset ? m.eps.list.concat(r.episodes) : r.episodes.slice(), total: r.totalEpisodes };
            U.refreshSoon(app, scr);
        }, e => { if (m.season !== season) return; m.eps = { status: 'error', list: m.eps.list, total: 0, error: e }; U.refreshSoon(app, scr); });
    }
    scr.model = m;
    scr.load = load;
    // pictures: the details' own, else the card the screen was opened from (TMDB TV details may lack a poster)
    const card = args.card || {};
    const posterOf = d => d.posterPath || card.posterPath || null;
    const backdropOf = d => d.backdropPath || card.backdropPath || null;
    function reloadLibraryParts() { load(); if (m.season !== null) loadSeason(0); }
    scr.onShow = () => {
        if (m.d.status === 'idle') load();
        else if (m.stale) { m.stale = false; reloadLibraryParts(); }
    };
    // progress is saved every 10 s while the player (over this screen) plays: a covered Details screen only
    // marks itself stale and reloads once it is shown again
    U.listen(app, scr, 'library', ev => {
        if (ev.what !== 'progress' && ev.what !== 'history') return;
        if (app.host.topScreen() === scr) reloadLibraryParts(); else m.stale = true;
    });
    U.listen(app, scr, 'core', s => { if (s === 'up' && m.d.status !== 'ok') load(); });

    /** Watched for a while and not to the end: «Продолжить», and an episode picked in the list goes on there. */
    const goesOn = p => !!p && p.posMs >= 30000 && !p.watched;
    function meta(d) {
        const a = [];
        if (d.year) a.push(String(d.year));
        if (d.runtimeMin) a.push(app.t('details.minutes', { n: d.runtimeMin }));
        if (d.numberOfSeasons) a.push(app.t('details.seasonsCount', { n: d.numberOfSeasons }));
        if (d.rating) a.push('TMDB ' + d.rating.toFixed(1));
        if (d.certification) a.push(d.certification);
        if (d.genres && d.genres.length) a.push(d.genres.slice(0, 3).map(g => g.name).join(', '));
        return a.join(' · ');
    }
    /** The item to play now: movie, or the series' next episode (last played, else S1E1 of the season shown). */
    function playItem(d, ep) {
        if (d.tmdbType === 'movie') return { tmdbType: 'movie', tmdbId: d.tmdbId };
        if (ep) return { tmdbType: 'tv', tmdbId: d.tmdbId, season: m.season, episode: ep.episode };
        if (d.lastEpisode) {
            const le = d.lastEpisode;
            return { tmdbType: 'tv', tmdbId: d.tmdbId, season: le.season, episode: le.watched ? le.episode + 1 : le.episode };
        }
        const first = m.eps.list[0];
        return { tmdbType: 'tv', tmdbId: d.tmdbId, season: m.season !== null ? m.season : 1, episode: first ? first.episode : 1 };
    }
    function openSources(item, autoplay, resume) {
        const d = m.d.data;
        app.open('sources', { item: item, title: d.title, year: d.year, posterPath: posterOf(d), autoplay: autoplay, resume: resume, details: d });
    }
    // Owner decision (0.1.4): Смотреть, Продолжить and an episode open the list of sources and start nothing,
    // because the dubbing language of an automatic pick is unknown. Only the next episode starts by itself.
    function watch(resume, ep) { const d = m.d.data; if (d) openSources(playItem(d, ep), false, !!resume); }
    scr.watch = watch;

    function toggleBookmark() {
        const d = m.d.data;
        if (!d) return;
        const item = { tmdbType: d.tmdbType, tmdbId: d.tmdbId };
        const was = m.bookmarked;
        m.bookmarked = !was;
        U.refreshSoon(app, scr);
        const args2 = { item: item, title: d.title };
        if (posterOf(d)) args2.posterPath = posterOf(d);
        if (d.year) args2.year = d.year;
        app.call(was ? 'library.bookmark.remove' : 'library.bookmark.add', was ? { item: item } : args2).then(
            () => app.toast(app.t(was ? 'details.bookmarkRemoved' : 'details.bookmarkAdded')),
            e => { m.bookmarked = was; U.refreshSoon(app, scr); kit.toastError(app, e, 'library.bookmark'); });
    }

    function top(ctx, d) {
        const t = ctx.theme, w = kit.mainWidth(ctx) - 2 * t.space(4), h = Math.min(360, Math.round(ctx.view.safe.h * 0.52));
        const st = ui.Stack({ key: 'det:top', height: h, radius: t.radius.lg, background: t.colors.surfaceRaised });
        const backdrop = backdropOf(d), poster = posterOf(d);
        if (backdrop) {
            const pw = Math.min(1024, w), ph = Math.max(1, Math.round(h * pw / w));
            st.add(ui.Image({ key: 'det:backdrop', fill: true, radius: t.radius.lg, picture: app.pics.key(backdrop, 'w1280', pw, ph, 'cover') }));
        }
        st.add(ui.Container({ key: 'det:scrim', fill: true, background: t.colors.scrim, radius: t.radius.lg }));
        const posterH = h - 2 * t.space(3), posterW = Math.round(posterH * 2 / 3);
        const row = ui.Row({ key: 'det:row', fill: true, padding: t.space(3), gap: t.space(4), align: 'start' });
        const ps = ui.Stack({ key: 'det:posterBox', width: posterW, height: posterH, radius: t.radius.md, background: t.colors.surfaceHigh });
        ps.add(ui.Image({ key: 'det:poster', width: posterW, height: posterH, radius: t.radius.md, picture: app.pics.key(poster, 'w500', posterW, posterH, 'cover') || null }));
        // no picture at all: the title on the placeholder, like a poster card without a poster
        if (!poster) ps.add(ui.Text({ key: 'det:poster:ph', text: d.title, style: t.type.bodyStrong, color: t.colors.textDim, maxLines: 4, width: posterW - t.space(4), alignX: 'center', alignY: 'center', textAlign: 'center' }));
        row.add(ps);
        const textW = w - posterW - t.space(10);
        const col = ui.Column({ key: 'det:text', grow: 1, gap: t.space(1), align: 'start' });
        col.add(
            ui.Text({ key: 'det:title', text: d.title, style: t.type.hero, color: t.colors.text, width: textW }),
            ui.Text({ key: 'det:meta', text: meta(d), style: t.type.secondary, color: t.colors.textDim, width: textW }),
            ui.Text({ key: 'det:overview', text: d.overview || '', style: t.type.secondary, color: t.colors.text, maxLines: 2, width: textW, visible: !!d.overview }),
            ui.Container({ key: 'det:sp', height: t.space(1) }));
        const btns = ui.Row({ key: 'det:buttons', gap: t.space(2), focusScope: 'det:buttons' });
        const prog = d.tmdbType === 'movie' ? d.progress : d.lastEpisode;
        btns.add(ui.Button({ key: 'det:watch', label: app.t('details.watch'), variant: 'primary', onPress: () => watch(false) }, t));
        if (goesOn(prog)) {
            const label = d.tmdbType === 'movie' ? app.t('details.continue', { time: app.fmt.time(prog.posMs) }) : app.t('details.continueEp', { s: prog.season, e: prog.episode });
            btns.add(ui.Button({ key: 'det:continue', label: label, variant: 'secondary', onPress: () => watch(true) }, t));
        }
        btns.add(ui.Button({ key: 'det:bookmark', label: app.t(m.bookmarked ? 'details.bookmarked' : 'details.bookmark'), variant: 'secondary', onPress: toggleBookmark }, t));
        col.add(btns);
        row.add(col);
        st.add(row);
        return st;
    }

    function seasons(ctx, d) {
        const t = ctx.theme, out = [];
        const chips = ui.ScrollView({ key: 'det:seasons', direction: 'x', gap: t.space(1.5), focusScope: 'det:seasons', padding: [t.space(1), t.space(1)] });
        d.seasons.forEach(s => chips.add(ui.Button({ key: 'det:s' + s.season, label: s.name || app.t('details.season', { n: s.season }), variant: s.season === m.season ? 'primary' : 'secondary', onPress: () => {
            if (m.season === s.season) return;
            m.season = s.season; loadSeason(0); U.refreshSoon(app, scr);
        } }, t)));
        out.push(ui.Text({ key: 'det:seasons:title', text: app.t('details.seasons'), style: t.type.secondaryStrong, color: t.colors.text }), chips);
        const list = ui.Column({ key: 'det:eps', gap: t.space(1), align: 'stretch', focusScope: 'det:eps' });
        if (m.eps.status === 'loading') for (let i = 0; i < 4; i++) list.add(ui.Skeleton('det:epsk' + i, kit.mainWidth(ctx) - 2 * t.space(4), t.touch.minTarget, t));
        else if (m.eps.status === 'error') {
            list.add(kit.choiceRow(ctx, 'det:eps:retry', kit.errorText(app, m.eps.error), app.t('common.retry'), () => loadSeason(0)));
            // the error rule: an UNKNOWN error also offers «Сообщить разработчику» (or the dim reason it is not offered)
            if (!kit.errorInfo(app, m.eps.error).known) list.add(kit.reportControl(ctx, 'det:eps:report', () => kit.errorReport(app, 'details', 'catalog.season', m.eps.error, { title: args.card ? args.card.title : undefined }), null, { width: kit.mainWidth(ctx) - 2 * t.space(4) }));
        }
        const barW = 240;
        m.eps.list.forEach(ep => {
            const b = ui.Button({ key: 'det:ep' + ep.episode, variant: 'secondary', radius: t.radius.md, justify: 'spaceBetween', padding: [t.space(1), t.space(3)], gap: t.space(3), onPress: () => watch(goesOn(ep.progress), ep) }, t);
            const left = ui.Column({ key: 'det:ep' + ep.episode + ':l', gap: 2 });
            left.add(ui.Text({ key: 'det:ep' + ep.episode + ':name', text: app.t('details.episode', { n: ep.episode, name: ep.name }), style: t.type.body, color: t.colors.text, width: kit.mainWidth(ctx) - 2 * t.space(4) - barW - t.space(12) }));
            const info = [];
            if (ep.airDate) info.push(ep.airDate);
            if (ep.runtimeMin) info.push(app.t('details.minutes', { n: ep.runtimeMin }));
            if (ep.progress && ep.progress.watched) info.push(app.t('details.watched'));
            if (info.length) left.add(ui.Text({ key: 'det:ep' + ep.episode + ':info', text: info.join(' · '), style: t.type.secondary, color: t.colors.textDim }));
            b.add(left);
            const frac = ep.progress && ep.progress.durationMs ? ep.progress.posMs / ep.progress.durationMs : 0;
            b.add(ui.ProgressBar('det:ep' + ep.episode + ':prog', ep.progress && ep.progress.watched ? 1 : frac, barW, t));
            list.add(b);
        });
        if (m.eps.status === 'ok' && m.eps.list.length < m.eps.total) list.add(ui.Button({ key: 'det:eps:more', label: app.t('details.moreEpisodes'), variant: 'secondary', alignSelf: 'center', onPress: () => loadSeason(m.eps.list.length) }, t));
        out.push(list);
        return out;
    }

    scr.build = function (ctx) {
        const t = ctx.theme, st = m.d;
        if (!st.data) {
            scr.initialFocus = st.status === 'error' ? 'det:retry' : 'det:watch';
            if (st.status === 'error') return kit.frame(ctx, kit.sectionOf(ctx, scr), kit.errorBox(ctx, 'det:msg', args.card ? args.card.title : app.t('home.rowError'), st.error, [{ key: 'det:retry', label: app.t('common.retry'), onPress: () => load() }, { key: 'det:back', label: app.t('common.back'), onPress: () => app.host.back('button') }], () => kit.errorReport(app, 'details', 'catalog.details', st.error, { title: args.card ? args.card.title : undefined })));
            return kit.frame(ctx, kit.sectionOf(ctx, scr), kit.messageBox(ctx, 'det:msg', args.card ? args.card.title : app.t('common.loading'), app.t('common.loading'), [{ key: 'det:back', label: app.t('common.back'), onPress: () => app.host.back('button') }]));
        }
        const d = st.data;
        scr.initialFocus = goesOn(d.tmdbType === 'movie' ? d.progress : d.lastEpisode) ? 'det:continue' : 'det:watch';
        const pg = kit.page(ctx, 'det:page', { gap: t.space(2) });
        pg.add(kit.header(ctx, 'det:hdr', null));
        pg.add(top(ctx, d));
        if (d.tmdbType === 'tv' && d.seasons && d.seasons.length) seasons(ctx, d).forEach(n => pg.add(n));
        const small = kit.posterSize(ctx, 210);
        if (d.cast && d.cast.length) {
            pg.add(kit.cardRow(ctx, 'det:cast', app.t('details.cast'), { status: 'ok', items: d.cast }, (p, i) =>
                kit.posterCard(ctx, 'det:cast:' + i, { tmdbType: 'person', tmdbId: p.personId, title: p.name, profilePath: p.profilePath }, small, () => app.open('person', { personId: p.personId, name: p.name }), { meta: p.character || p.job || '' }), { size: small }));
        }
        if (d.recommendations && d.recommendations.length) {
            pg.add(kit.cardRow(ctx, 'det:similar', app.t('details.similar'), { status: 'ok', items: d.recommendations }, (c, i) =>
                kit.posterCard(ctx, 'det:sim:' + i, c, small, () => app.open('details', { tmdbType: c.tmdbType, tmdbId: c.tmdbId, card: c })), { size: small }));
        }
        return kit.frame(ctx, kit.sectionOf(ctx, scr), pg);
    };
    return scr;
}

function personScreen(app, args) {
    const m = { p: { status: 'idle' } };
    const scr = { id: 'person:' + args.personId, initialFocus: null, model: m };
    const load = () => U.load(app, scr, m.p, 'catalog.person', { personId: args.personId });
    scr.load = load;
    scr.onShow = () => { if (m.p.status === 'idle') load(); };
    scr.build = function (ctx) {
        const t = ctx.theme, st = m.p;
        if (!st.data) {
            const err = st.status === 'error';
            scr.initialFocus = err ? 'person:retry' : null;
            const btns = [err ? { key: 'person:retry', label: app.t('common.retry'), onPress: load } : null, { key: 'person:back', label: app.t('common.back'), onPress: () => app.host.back('button') }].filter(Boolean);
            return kit.frame(ctx, kit.sectionOf(ctx, scr), err ? kit.errorBox(ctx, 'person:msg', args.name || '', st.error, btns, () => kit.errorReport(app, 'person', 'catalog.person', st.error, { title: args.name }))
                : kit.messageBox(ctx, 'person:msg', args.name || '', app.t('common.loading'), btns));
        }
        scr.initialFocus = null;
        const p = st.data, pg = kit.page(ctx, 'person:page', { gap: t.space(2) });
        pg.add(kit.header(ctx, 'person:hdr', null));
        const head = ui.Row({ key: 'person:head', gap: t.space(4), align: 'start' });
        head.add(ui.Image({ key: 'person:photo', width: 200, height: 300, radius: t.radius.md, picture: app.pics.key(p.profilePath, 'w342', 200, 300, 'cover') || null }));
        const col = ui.Column({ key: 'person:text', gap: t.space(1) });
        const w = kit.mainWidth(ctx) - 200 - t.space(12);
        col.add(ui.Text({ key: 'person:name', text: p.name, style: t.type.hero, color: t.colors.text, width: w }));
        const info = [p.birthday, p.placeOfBirth, p.knownFor ? app.t('details.knownFor', { v: p.knownFor }) : null].filter(Boolean).join(' · ');
        if (info) col.add(ui.Text({ key: 'person:info', text: info, style: t.type.secondary, color: t.colors.textDim, width: w }));
        if (p.biography) col.add(ui.Text({ key: 'person:bio', text: p.biography, style: t.type.secondary, color: t.colors.text, maxLines: 6, width: w }));
        head.add(col);
        pg.add(head);
        const small = kit.posterSize(ctx, 210);
        pg.add(kit.cardRow(ctx, 'person:credits', app.t('details.filmography'), { status: p.credits.length ? 'ok' : 'empty', items: p.credits }, (c, i) =>
            kit.posterCard(ctx, 'person:c' + i, c, small, () => app.open('details', { tmdbType: c.tmdbType, tmdbId: c.tmdbId, card: c })), { size: small }));
        return kit.frame(ctx, kit.sectionOf(ctx, scr), pg);
    };
    return scr;
}

module.exports = { detailsScreen: detailsScreen, personScreen: personScreen };
