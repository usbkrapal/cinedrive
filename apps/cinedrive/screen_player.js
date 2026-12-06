// SPDX-License-Identifier: MIT
'use strict';
// Player screen (ARCHITECTURE §5.3, docs/PLAYER_CLIENT.md, ADR-0017, ADR-0020).
//   1. Core prepared the session (playback.prepare) and sent it to the player on player-ctl.sock; here the
//      UI connects to player.sock and opens it with the one-use token: open {session, startMs, autoplay}.
//   2. The player's 'video' event names its MGVF file; the UI sends VIDEO (13) for it and draws op 19 in a
//      Video node only while the drive decision allows a picture. The gate closing removes op 19 in the
//      next frame and sends video {on:false} (the player stops decoding); audio goes on or pauses by mode.
//   3. OSD over the picture (drawn after op 19): title, status (buffering, errors, the driving message),
//      progress with times, −/+ seek (player.seekStepS and 30 s), play/pause, audio track (re-opens the
//      file with another track through a fresh session), subtitles (only when the player reports any),
//      next episode. Without a picture (audio only while moving, or not yet armed): the podcast view.
//   4. Progress: library.progress.save every 10 s while playing and on pause, stop, end and leaving.
//   5. Car audio: the player's ADTS files go to the platform's MediaAudio (bindAudioToPlayer); the car's
//      clock drives the player (unverified on car, U-A1..U-A3).
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const SM = require('./settings_model');
const { bindAudioToPlayer } = require('../../packages/platform/media_audio_bridge');

const SAVE_EVERY_MS = 10000;
// States in which the player takes `pause` (docs/PLAYER.md §state table); in Resolving, Connecting, Seeking and
// Reconnecting `pause` is a no-op there, so a moving pause is (re)sent once the player is back in one of these.
const PAUSABLE = ['Ready', 'Playing', 'Buffering'];
const SOUNDING = ['Playing', 'Buffering'];
const SUB_STATES = { Buffering: 'player.buffering', Connecting: 'player.connecting', Resolving: 'player.connecting', Reconnecting: 'player.reconnecting', Seeking: 'player.buffering' };

function playerScreen(app, args) {
    const m = {
        phase: 'connecting', state: 'Idle', posMs: args.startMs || 0, durationMs: (args.durationMs || null), info: null, videoPath: null,
        error: null, audioTrack: null, subsOn: false, movingPaused: false, lastSaveAt: 0, lastSavedPos: -1, reopening: false
    };
    const scr = { id: 'player', initialFocus: 'pl:toggle', model: m };
    let client = null, offs = [], audioBind = null, alive = true;
    const seekSmall = () => (app.settings && app.settings['player.seekStepS']) || 10;
    const seekBig = () => (seekSmall() >= 30 ? 60 : 30);

    function decision() { return app.drive.decision(); }
    function pictureAllowed() { return decision().video === true; }

    /* ---------- player connection ---------- */
    function on(ev, fn) { client.on(ev, fn); offs.push(() => client.removeListener(ev, fn)); }
    function detach() { offs.forEach(f => { try { f(); } catch (e) { /* gone */ } }); offs = []; if (audioBind) { audioBind.unbind(); audioBind = null; } }

    function open(session, startMs, audioTrack) {
        m.phase = 'connecting'; m.error = null;
        rebuild();
        return app.track(app.player.ensure().then(c => {
            if (!alive) return null;
            if (client !== c) { detach(); client = c; wire(); }
            // «Пауза» while moving: never start the sound (auto-next episode or «Смотреть» in motion)
            const a = { session: session, startMs: startMs || 0, autoplay: decision().audio === 'play' };
            if (audioTrack != null) a.audioTrack = audioTrack;
            return c.open(a).then(() => {
                if (!alive) return;
                m.phase = 'open';
                applyGate(true);
                rebuild();
            });
        }).catch(e => fail(e)));
    }
    function wire() {
        on('state', ev => {
            const prev = m.state;
            m.state = ev.state;
            if (ev.state === 'Ended') { m.phase = 'ended'; save(true); onEnded(); }
            if (ev.state === 'Paused' && prev !== 'Paused') save(true);
            if (ev.state === 'Error' && !m.error) m.error = { code: ev.reason || 'internal' };
            // back to playing (after Reconnecting, Seeking, Suspended ...) while «Пауза» holds: pause again
            if (SOUNDING.indexOf(ev.state) >= 0 && m.phase === 'open' && decision().audio === 'pause') pauseForDriving();
            rebuild();
        });
        on('time', ev => {
            m.posMs = ev.posMs;
            if (ev.durationMs != null) m.durationMs = ev.durationMs;
            updateTime();
            if (m.state === 'Playing' && app.now() - m.lastSaveAt >= SAVE_EVERY_MS) save(false);
        });
        on('info', ev => { m.info = ev; if (ev.durationMs != null) m.durationMs = ev.durationMs; rebuild(); });
        on('video', ev => {
            m.videoPath = ev.path;
            try { if (app.link.setVideo) app.link.setVideo(app.VIDEO_ID, ev.path); } catch (e) { app.log.warn('VIDEO: ' + e.message); }
            rebuild();
        });
        on('playerError', ev => { m.error = ev; rebuild(); });
        on('close', () => { if (!alive) return; m.error = { code: 'player_down' }; m.phase = 'error'; detach(); client = null; rebuild(); });
        if (app.platform && app.platform.createMediaAudio) {
            try {
                if (!app.mediaAudio) app.mediaAudio = app.platform.createMediaAudio();
                audioBind = bindAudioToPlayer(app.mediaAudio, client, {
                    onError: e => app.log.warn('car audio: ' + e.code),
                    onRouteLost: () => { app.toast(app.t('player.pause')); rebuild(); }
                });
            } catch (e) { app.log.warn('car audio: ' + (e && e.message || e)); }
        }
    }
    function fail(e) {
        if (!alive) return;
        m.phase = 'error';
        m.error = { code: e && e.code || 'internal' };
        rebuild();
    }
    function cmd(name, a) {
        if (!client) return Promise.resolve(null);
        let p;
        try { p = a === undefined ? client[name]() : client[name](a); } catch (e) { p = Promise.reject(e); }
        return app.track(Promise.resolve(p).catch(e => { app.toast(kit.errorText(app, e)); return null; }));
    }

    /* ---------- park gate (ADR-0020) ---------- */
    function pauseForDriving() {
        m.movingPaused = true;
        if (PAUSABLE.indexOf(m.state) >= 0) { cmd('pause'); save(true); }
    }
    function applyGate(initial) {
        const d = decision(), node = app.host.scene.find('pl:video');
        const show = d.video === true && !!m.videoPath;
        if (node && node.props.active !== show) node.set({ active: show });      // op 19 leaves in the next frame
        if (client && m.phase === 'open') {
            cmd('video', d.video === true);
            // any state that is or may become sound: pause now if the player takes it, else when it is back
            // in Playing/Buffering (the 'state' handler); Paused, Ended, Idle and Error stay as they are
            if (d.audio === 'pause' && (initial || ['Paused', 'Ended', 'Idle', 'Error'].indexOf(m.state) < 0)) pauseForDriving();
        }
        if (d.video && d.reason === 'parked') { /* back at a stop: the picture returns; a moving pause stays until «Пуск» */ }
        app.host.invalidate();
    }
    scr.applyGate = applyGate;

    /* ---------- progress ---------- */
    function save(force) {
        if (!args.item || !(m.durationMs > 0)) return;
        if (!force && m.posMs === m.lastSavedPos) return;
        m.lastSaveAt = app.now(); m.lastSavedPos = m.posMs;
        const a = { item: args.item, posMs: Math.max(0, Math.min(m.posMs, m.durationMs)), durationMs: m.durationMs, title: args.title };
        if (args.posterPath) a.posterPath = args.posterPath;
        if (args.year) a.year = args.year;
        app.call('library.progress.save', a).catch(e => app.log.warn('progress.save: ' + (e && e.code)));
    }
    scr.save = save;

    /* ---------- actions ---------- */
    function toggle() {
        if (m.state === 'Playing' || m.state === 'Buffering') { cmd('pause'); return; }
        if (decision().audio === 'pause' && !pictureAllowed()) { app.toast(app.t('player.pausedMoving')); return; }
        m.movingPaused = false;
        if (m.phase === 'ended') { cmd('seek', { ms: 0 }).then(() => cmd('play')); m.phase = 'open'; return; }
        cmd('play');
    }
    /** ADR-0020: switching «Видео в движении» off works at once, also while moving (Settings are locked then). */
    function vimOff() { SM.save(app, { 'playback.drivingMode': 'pause' }).then(() => rebuild()); }
    scr.vimOff = vimOff;
    function seek(sec) { m.posMs = Math.max(0, m.posMs + sec * 1000); updateTime(); cmd('seek', { deltaMs: sec * 1000 }); }
    /** Another audio track or a retry: a new session for the same file from the current position. */
    function reopen(audioTrack) {
        if (m.reopening) return;
        m.reopening = true;
        save(true);
        const a = { sourceId: args.sourceId, item: args.item, title: args.title, startMs: Math.round(m.posMs), consentKeyedLink: args.consent === true };
        if (args.file && args.file.fileIndex) a.fileIndex = args.file.fileIndex;
        app.call('playback.prepare', a).then(r => {
            m.reopening = false;
            if (r.status !== 'ready') throw Object.assign(new Error('choose_file'), { code: 'not_found' });
            if (audioTrack != null) m.audioTrack = audioTrack;
            return open(r.session, r.startMs, audioTrack != null ? audioTrack : m.audioTrack);
        }).catch(e => { m.reopening = false; fail(e); });
    }
    scr.reopen = reopen;
    function nextAudio() {
        const tracks = (m.info && m.info.audio) || [];
        if (tracks.length < 2) return;
        const cur = m.audioTrack != null ? m.audioTrack : (tracks.filter(x => x.selected)[0] || tracks[0]).index;
        const i = tracks.findIndex(x => x.index === cur);
        reopen(tracks[(i + 1) % tracks.length].index);
    }
    function nextItem() {
        const it = args.item;
        if (!it || it.tmdbType !== 'tv' || it.episode === undefined) return null;
        return { tmdbType: 'tv', tmdbId: it.tmdbId, season: it.season, episode: it.episode + 1 };
    }
    function playNext() {
        const next = nextItem();
        if (!next) return;
        const host = app.host;
        host.back('next');                                       // this player screen
        const top = host.topScreen();
        if (top && top.id === 'sources') host.back('next');      // the previous episode's picker
        app.open('sources', { item: next, title: args.title, year: args.year, posterPath: args.posterPath, autoplay: true, resume: false, details: args.details });
    }
    function onEnded() { if (nextItem() && app.settings && app.settings['player.autoNext'] !== false) app.timers.setTimeout(() => { if (alive) playNext(); }, 1500); }

    /* ---------- lifecycle ---------- */
    scr.onShow = () => { if (m.phase === 'connecting' && !client && args.session) open(args.session, args.startMs); };
    const offDrive = () => app.removeListener('drive', onDrive);
    function onDrive() { applyGate(false); rebuild(); }
    app.on('drive', onDrive);
    scr.onPop = () => {
        alive = false;
        offDrive();
        save(true);
        if (client) { const c = client; c.video(false).catch(() => {}); c.stop().catch(() => {}); }
        detach();
        client = null;
        try { if (app.link.dropVideo) app.link.dropVideo(app.VIDEO_ID); } catch (e) { /* gone */ }
    };

    /* ---------- drawing ---------- */
    function rebuild() { if (alive) app.host.refresh(scr); }
    function timeText() { return app.fmt.time(m.posMs) + (m.durationMs ? ' / ' + app.fmt.time(m.durationMs) : ''); }
    function updateTime() {
        const n = app.host.scene.find('pl:time');
        if (n) n.set({ text: timeText() });
        ui.setProgress(app.host.scene, 'pl:prog', m.durationMs ? m.posMs / m.durationMs : 0);
        app.host.invalidate();
    }
    function statusText() {
        const d = decision();
        if (m.error) {
            const code = m.error.code;
            const named = app.t('player.errorCode.' + code);
            const msg = named !== 'player.errorCode.' + code ? named : kit.errorText(app, { code: code });
            return app.t('player.error', { msg: msg });
        }
        if (!d.video) {
            if (d.reason === 'moving_pause') return app.t('player.pausedMoving');
            if (d.reason === 'not_armed') return app.t('player.vimNotArmed');
            if (d.reason === 'consent_required') return app.t('player.consentRequired');
            if (d.reason === 'moving_audio_only' || d.reason === 'vehicle_disallows') return app.t('player.audioOnlyMoving');
            return app.t('player.videoOff');
        }
        if (m.phase === 'ended') return app.t('player.ended');
        if (m.phase === 'connecting') return app.t('player.connecting');
        if (m.movingPaused && m.state === 'Paused') return app.t('player.resumeHint');
        return SUB_STATES[m.state] ? app.t(SUB_STATES[m.state]) : '';
    }
    function audioLabel() {
        const tr = (m.info && m.info.audio) || [];
        if (!tr.length) return app.t('player.audioNone');
        const cur = m.audioTrack != null ? tr.filter(x => x.index === m.audioTrack)[0] : (tr.filter(x => x.selected)[0] || tr[0]);
        const c = cur || tr[0];
        return app.t('player.audio', { name: (c.lang || '#' + c.index) + ' ' + String(c.codec || '').toUpperCase() });
    }
    function controls(ctx, W) {
        const t = ctx.theme, playing = m.state === 'Playing' || m.state === 'Buffering';
        const row = ui.Row({ key: 'pl:ctl', gap: t.space(1.5), align: 'center', focusScope: 'pl:ctl', justify: 'center' });
        const b = (key, label, onPress, variant, extra) => row.add(ui.Button(Object.assign({ key: key, label: label, variant: variant || 'secondary', onPress: onPress }, extra || {}), t));
        b('pl:back', app.t('common.back'), () => app.host.back('button'));
        b('pl:rew2', app.t('player.back10', { n: seekBig() }), () => seek(-seekBig()));
        b('pl:rew', app.t('player.back10', { n: seekSmall() }), () => seek(-seekSmall()));
        b('pl:toggle', app.t(playing ? 'player.pause' : 'player.play'), toggle, 'primary', { minWidth: 180 });
        b('pl:fwd', app.t('player.fwd10', { n: seekSmall() }), () => seek(seekSmall()));
        b('pl:fwd2', app.t('player.fwd10', { n: seekBig() }), () => seek(seekBig()));
        const tracks = (m.info && m.info.audio) || [];
        if (tracks.length > 1) b('pl:audio', audioLabel(), nextAudio);
        const subs = (m.info && m.info.subs) || [];
        if (subs.length) b('pl:subs', app.t('player.subs', { v: app.t(m.subsOn ? 'common.on' : 'common.off') }), () => { m.subsOn = !m.subsOn; rebuild(); });
        if (nextItem()) b('pl:next', app.t('player.next'), playNext);
        if (app.settings && app.settings['playback.drivingMode'] === 'videoForPassengers') b('pl:vimOff', app.t('player.vimOff'), vimOff);
        if (m.error) b('pl:retry', app.t('common.retry'), () => reopen(null));
        return row;
    }
    function bottom(ctx, W) {
        const t = ctx.theme;
        const panel = ui.Column({ key: 'pl:osd', alignY: 'end', width: W, background: t.colors.scrim, padding: [t.space(2), t.space(4)], gap: t.space(1.5), align: 'stretch' });
        const line = ui.Row({ key: 'pl:line', gap: t.space(3), align: 'center' });
        line.add(ui.ProgressBar('pl:prog', m.durationMs ? m.posMs / m.durationMs : 0, W - 2 * t.space(4) - 340, t, { height: 8 }));
        line.add(ui.Text({ key: 'pl:time', text: timeText(), style: t.type.secondary, color: t.colors.text, width: 310, textAlign: 'right' }));
        panel.add(line, controls(ctx, W));
        return panel;
    }

    scr.build = function (ctx) {
        const t = ctx.theme, v = ctx.view, W = v.safe.w, d = decision();
        const showPicture = d.video === true && !!m.videoPath;
        const st = ui.Stack({ key: 'pl', grow: 1, background: '#000000' });
        st.add(ui.Video({ key: 'pl:video', fill: true, videoId: app.VIDEO_ID, active: showPicture }));
        if (!d.video) {
            // podcast view: no picture while moving (audio only / not armed / paused)
            const pc = ui.Row({ key: 'pl:podcast', fill: true, padding: [t.space(4), t.space(6), 220, t.space(6)], gap: t.space(5), align: 'center', background: t.colors.bg });
            const ph = Math.min(360, v.safe.h - 300), pw = Math.round(ph * 2 / 3);
            pc.add(ui.Image({ key: 'pl:poster', width: pw, height: ph, radius: t.radius.md, picture: app.pics.key(args.posterPath, 'w342', pw, ph, 'cover') || null }));
            pc.add(ui.Column({ key: 'pl:podcast:text', gap: t.space(1) }).add(
                ui.Text({ key: 'pl:podcast:kind', text: app.t('player.podcast'), style: t.type.secondaryStrong, color: t.colors.accentHi }),
                ui.Text({ key: 'pl:podcast:title', text: args.title || '', style: t.type.hero, color: t.colors.text, width: W - pw - t.space(20) })));
            st.add(pc);
        }
        const topBar = ui.Column({ key: 'pl:top', alignY: 'start', width: W, background: t.colors.scrim, padding: [t.space(2), t.space(4)], gap: t.space(0.5) });
        topBar.add(ui.Text({ key: 'pl:title', text: (args.title || '') + (args.item && args.item.episode !== undefined ? ' · S' + args.item.season + 'E' + args.item.episode : ''), style: t.type.bodyStrong, color: t.colors.text, width: W - t.space(8) }));
        const s = statusText();
        topBar.add(ui.Text({ key: 'pl:status', text: s || ' ', style: t.type.secondary, color: m.error ? t.colors.danger : t.colors.warning, visible: !!s }));
        st.add(topBar, bottom(ctx, W));
        return kit.frame(ctx, null, st);
    };
    return scr;
}

module.exports = { playerScreen: playerScreen, SAVE_EVERY_MS: SAVE_EVERY_MS };
