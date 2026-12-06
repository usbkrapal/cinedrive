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
//   6. Waiting is never silent: the status names the stage and its seconds, ticking once a second
//      («Подключение к TorrServer… 25 с», «Переподключение (попытка 3)… 4 с», «Буферизация 40% · 6 с»),
//      from the player's `progress` event when it sends one (docs/PLAYER.md §7), else from its states.
//      STALL_MS without media (from the open until the first picture/sound, later one continuous wait)
//      shows «TorrServer не отдаёт данные N с» with «Повторить» and «Назад»; nothing is canceled by itself.
//      The podcast view (no picture while moving) shows the same line.
//   7. One connection, several sessions: the old session's last events can still arrive after open() was
//      called, and even after its reply (the player queues events apart from replies). 'Resolving' is the
//      first event of every session, so it drops whatever the old one left on screen.
//   8. «Повторить» / another track answered `expired` (Core restarted, its source list is gone): the sources
//      screen of the same item searches again and plays from the current position (searchAgain).
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const { createCancelSource } = require('../../packages/networking/cancel_token');
const { bindAudioToPlayer } = require('../../packages/platform/media_audio_bridge');

const SAVE_EVERY_MS = 10000;
const STALL_MS = 45000;          // no media this long: the «TorrServer не отдаёт данные» notice
const TICK_MS = 1000;            // the waiting seconds on screen
// what the player is waiting for, by state (the `progress` event names it directly when present)
const WAIT_KIND = { Resolving: 'connecting', Connecting: 'connecting', Reconnecting: 'reconnecting', Buffering: 'buffering', Seeking: 'buffering' };
// media has arrived once the player reached one of these
const MEDIA_STATES = ['Ready', 'Playing', 'Paused', 'Ended'];
// States in which the player takes `pause` (docs/PLAYER.md §state table); in Resolving, Connecting, Seeking and
// Reconnecting `pause` is a no-op there, so a moving pause is (re)sent once the player is back in one of these.
const PAUSABLE = ['Ready', 'Playing', 'Buffering'];
const SOUNDING = ['Playing', 'Buffering'];
const SUB_STATES = { Buffering: 'player.buffering', Connecting: 'player.connecting', Resolving: 'player.connecting', Reconnecting: 'player.reconnecting', Seeking: 'player.buffering' };

function playerScreen(app, args) {
    const m = {
        errorAt: 0,          // when m.error was set (ms): the report's error time
        phase: 'connecting', state: 'Idle', posMs: args.startMs || 0, durationMs: (args.durationMs || null), info: null, videoPath: null,
        error: null, audioTrack: null, subsOn: false, movingPaused: false, lastSaveAt: 0, lastSavedPos: -1,
        reopening: null,     // «Повторить» / another audio track while playback.prepare runs: {since, trouble, cancel}
        // waiting: openAt (this session's open), gotMedia, wait {kind, since, attempt, percent}, stallShown
        openAt: null, gotMedia: false, wait: null, stallShown: false,
        opening: null        // the session being opened, until its 'Resolving': {replied}
    };
    const scr = { id: 'player', initialFocus: 'pl:toggle', model: m };
    let client = null, offs = [], audioBind = null, alive = true, ticker = null;
    const seekSmall = () => (app.settings && app.settings['player.seekStepS']) || 10;
    const seekBig = () => (seekSmall() >= 30 ? 60 : 30);

    function decision() { return app.drive.decision(); }
    function pictureAllowed() { return decision().video === true; }

    /* ---------- player connection ---------- */
    function on(ev, fn) { client.on(ev, fn); offs.push(() => client.removeListener(ev, fn)); }
    function detach() { offs.forEach(f => { try { f(); } catch (e) { /* gone */ } }); offs = []; if (audioBind) { audioBind.unbind(); audioBind = null; } }

    function open(session, startMs, audioTrack) {
        m.phase = 'connecting'; m.error = null; m.errorAt = 0;
        m.openAt = app.now(); m.gotMedia = false; m.stallShown = false;
        const op = m.opening = { replied: false };
        m.wait = { kind: 'connecting', since: m.openAt, attempt: 1, percent: null };
        startTick();
        rebuild();
        return app.track(app.player.ensure().then(c => {
            if (!alive) return null;
            if (client !== c) { detach(); client = c; wire(); }
            // «Пауза» while moving: never start the sound (auto-next episode or «Смотреть» in motion)
            const a = { session: session, startMs: startMs || 0, autoplay: decision().audio === 'play' };
            if (audioTrack != null) a.audioTrack = audioTrack;
            return c.open(a).then(() => {
                op.replied = true;
                if (!alive) return;
                m.phase = 'open';
                applyGate(true);
                rebuild();
            });
        }).catch(e => { if (m.opening === op) m.opening = null; fail(e); }));
    }
    /** Before the open's reply an error or the end can only be the old session's (the new one starts with 'Resolving'). */
    function oldSession() { return !!m.opening && !m.opening.replied; }
    /** The new session's first event: an error, end or wait the old one left after open() is not its own. */
    function sessionStarted() {
        m.opening = null;
        m.error = null; m.errorAt = 0;
        m.gotMedia = false;
        m.wait = { kind: 'connecting', since: m.openAt, attempt: 1, percent: null };
        if (m.phase === 'ended') m.phase = 'open';
        realignTick();
    }
    function wire() {
        on('state', ev => {
            const prev = m.state;
            m.state = ev.state;
            if (ev.state === 'Resolving' && m.opening) sessionStarted();
            if (oldSession() && (ev.state === 'Error' || ev.state === 'Ended')) return;
            setWaitFromState(ev.state);
            if (ev.state === 'Ended') { m.phase = 'ended'; save(true); onEnded(); }
            if (ev.state === 'Paused' && prev !== 'Paused') save(true);
            if (ev.state === 'Error' && !m.error) setError({ code: ev.reason || 'internal' });
            // back to playing (after Reconnecting, Seeking, Suspended ...) while «Пауза» holds: pause again
            if (SOUNDING.indexOf(ev.state) >= 0 && sessionLive() && decision().audio === 'pause') pauseForDriving();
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
        on('playerError', ev => { if (oldSession()) return; setError(ev); rebuild(); });
        // 0.1.3 players: {stage: connecting|reconnecting|buffering, attempt, waitedMs, bytes, percent?}
        on('progress', ev => onProgress(ev));
        on('flags', ev => { if (ev && ev.flags && !ev.flags.reconnecting && m.wait && m.wait.kind === 'reconnecting') { setWaitFromState(m.state, true); rebuild(); } });
        on('close', () => { if (!alive) return; setError({ code: 'player_down' }); m.phase = 'error'; detach(); client = null; rebuild(); });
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
    /** The error on screen and WHEN it happened (the report carries this time, not the time of the press). */
    function setError(e) {
        m.error = e;
        m.errorAt = Date.now();
    }
    function fail(e) {
        if (!alive) return;
        m.phase = 'error';
        setError({ code: e && e.code || 'internal' });
        rebuild();
    }
    function cmd(name, a) {
        if (!client) return Promise.resolve(null);
        let p;
        try { p = a === undefined ? client[name]() : client[name](a); } catch (e) { p = Promise.reject(e); }
        return app.track(Promise.resolve(p).catch(e => { app.toast(kit.errorText(app, e)); return null; }));
    }

    /* ---------- waiting: stage, seconds, the stall notice ---------- */
    function setWaitFromState(state, force) {
        if (MEDIA_STATES.indexOf(state) >= 0) m.gotMedia = true;
        const kind = WAIT_KIND[state] || null;
        if (!kind) { m.wait = null; return; }
        if (force || !m.wait || m.wait.kind !== kind) { m.wait = { kind: kind, since: app.now(), attempt: (m.wait && m.wait.attempt) || 1, percent: null }; realignTick(); }
    }
    function onProgress(ev) {
        if (!alive || !ev || !WAIT_KIND_OK[ev.stage] || m.error || m.phase === 'ended') return;
        // a late event for a wait already over (the player is playing / paused again) is ignored
        if (ev.stage !== 'reconnecting' && m.phase === 'open' && !WAIT_KIND[m.state]) return;
        m.wait = { kind: ev.stage, since: app.now() - Math.max(0, +ev.waitedMs || 0), attempt: ev.attempt > 0 ? ev.attempt : 1, percent: ev.percent != null ? ev.percent : null };
        realignTick();
        tick();
    }
    const WAIT_KIND_OK = { connecting: 1, reconnecting: 1, buffering: 1 };
    /** ms without media: from the open until the first media, afterwards the current wait. */
    function stallMs() {
        if (m.reopening || m.error || m.phase === 'ended' || m.phase === 'error') return 0;
        if (!m.gotMedia && m.openAt != null) return app.now() - m.openAt;
        return m.wait ? app.now() - m.wait.since : 0;
    }
    function stalled() { return stallMs() >= STALL_MS; }
    const secs = ms => Math.max(0, Math.floor(ms / 1000));
    function waitText() {
        if (m.reopening) return app.t('player.reopening', { s: secs(app.now() - m.reopening.since) });
        if (m.error || m.phase === 'ended') return '';
        if (stalled()) return app.t('player.stalled', { s: secs(stallMs()) });
        const w = m.wait;
        if (!w) return '';
        const s = secs(app.now() - w.since);
        if (w.kind === 'connecting') return app.t('player.connectingTs', { s: s });
        if (w.kind === 'reconnecting') return app.t('player.reconnectingN', { n: w.attempt, s: s });
        return w.percent != null ? app.t('player.bufferingPct', { p: Math.round(w.percent), s: s }) : app.t('player.bufferingS', { s: s });
    }
    /** The next tick on the next whole second of the wait on screen (a one-shot timer, re-armed by tick()). */
    function startTick() {
        if (ticker || !alive) return;
        const ref = m.reopening ? m.reopening.since : stalled() && !m.gotMedia ? m.openAt : m.wait ? m.wait.since : m.openAt != null ? m.openAt : app.now();
        const delay = TICK_MS - (((app.now() - ref) % TICK_MS) + TICK_MS) % TICK_MS;
        ticker = app.timers.setTimeout(() => {
            ticker = null;
            try { tick(); } catch (e) { app.log.error('player tick: ' + (e && e.stack || e)); }
            startTick();
        }, delay || TICK_MS);
        if (ticker && ticker.unref) ticker.unref();
    }
    function stopTick() { if (ticker) { app.timers.clearTimeout(ticker); ticker = null; } }
    function realignTick() { if (ticker) { stopTick(); startTick(); } }
    /** Once a second (and on `progress`): the seconds in place; the stall notice (with Повторить) by a rebuild. */
    function tick() {
        if (!alive) { stopTick(); return; }
        const st = stalled();
        if (st !== m.stallShown) { m.stallShown = st; realignTick(); rebuild(); return; }
        if (!m.wait && !st && !m.reopening) return;
        const s = statusText(), n = app.host.scene.find('pl:status'), pn = app.host.scene.find('pl:podcast:status');
        if (n) n.set({ text: s || ' ', visible: !!s });
        if (pn) { const w = waitText(); pn.set({ text: w || ' ', visible: !!w }); }
        app.host.invalidate();
    }
    scr.tick = tick;

    /* ---------- park gate (ADR-0020) ---------- */
    function pauseForDriving() {
        m.movingPaused = true;
        if (PAUSABLE.indexOf(m.state) >= 0) { cmd('pause'); save(true); }
    }
    /** A session that sounds or may sound again, also after a failed re-open left the old one playing. */
    function sessionLive() { return m.phase === 'open' || (m.phase === 'error' && ['Idle', 'Error', 'Ended', 'Paused'].indexOf(m.state) < 0); }
    function applyGate(initial) {
        const d = decision(), node = app.host.scene.find('pl:video');
        const show = d.video === true && !!m.videoPath;
        if (node && node.props.active !== show) node.set({ active: show });      // op 19 leaves in the next frame
        if (client && sessionLive()) {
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
    /** ADR-0020: switching «Видео в движении» off works at once, also while moving (Settings are locked then)
     *  and without Core (app.driveOff locks here first, saves later). */
    function vimOff() { app.driveOff({ 'playback.drivingMode': 'pause' }).then(() => rebuild()); }
    scr.vimOff = vimOff;
    function seek(sec) { m.posMs = Math.max(0, m.posMs + sec * 1000); updateTime(); cmd('seek', { deltaMs: sec * 1000 }); }
    /** Another audio track or a retry: a new session for the same file from the current position. */
    function reopen(audioTrack) {
        if (m.reopening) return;
        const cancel = createCancelSource(), ro = { since: app.now(), trouble: !!m.error || stalled(), cancel: cancel };
        m.reopening = ro;        // m.phase stays: the old session may still sound and must follow the park gate
        realignTick();
        rebuild();
        save(true);
        const a = { sourceId: args.sourceId, item: args.item, title: args.title, startMs: Math.round(m.posMs), consentKeyedLink: args.consent === true };
        if (args.file && args.file.fileIndex) a.fileIndex = args.file.fileIndex;
        app.call('playback.prepare', a, { signal: cancel.token }).then(r => {
            m.reopening = null;
            if (!alive) return null;
            if (r.status !== 'ready') throw Object.assign(new Error('choose_file'), { code: 'not_found' });
            if (audioTrack != null) m.audioTrack = audioTrack;
            return open(r.session, r.startMs, audioTrack != null ? audioTrack : m.audioTrack);
        }).catch(e => {
            m.reopening = null;
            if (alive && e && e.code === 'expired' && args.item && app.host.topScreen() === scr) searchAgain(); else fail(e);
        });
    }
    /** Core no longer knows the source: find one again and go on from here. No park gate bypass: the new player
     *  screen opens by the drive decision like any other (picture off, paused in «Пауза» while moving). */
    function searchAgain() {
        const host = app.host, a = { item: args.item, title: args.title, year: args.year, posterPath: args.posterPath, autoplay: true, resume: true, startMs: Math.max(0, Math.round(m.posMs)), details: args.details };
        host.back('expired');                                    // this player screen (saves the position, stops the session)
        const top = host.topScreen();
        if (top && top.id === 'sources') host.back('expired');   // its list is expired too
        try {
            app.open('sources', a);
            app.toast(app.t('player.searchAgain'), 4000);
        } catch (e) {
            app.log.error('sources after expired: ' + (e && e.stack || e));
            app.toast(kit.errorText(app, { code: 'ui_build' }), 4000);
        }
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
    function onEnded() { if (nextItem() && app.settings && app.settings['player.autoNext'] !== false) app.timers.setTimeout(() => { if (alive && m.phase === 'ended' && !m.reopening) playNext(); }, 1500); }

    /* ---------- lifecycle ---------- */
    scr.onShow = () => { if (m.phase === 'connecting' && !client && args.session) open(args.session, args.startMs); };
    const offDrive = () => app.removeListener('drive', onDrive);
    function onDrive() { applyGate(false); rebuild(); }
    app.on('drive', onDrive);
    scr.onPop = () => {
        alive = false;
        stopTick();
        if (m.reopening) m.reopening.cancel.cancel('closed');
        offDrive();
        save(true);
        if (client) { const c = client; c.video(false).catch(() => {}); c.stop().catch(() => {}); }
        detach();
        client = null;
        try { if (app.link.dropVideo) app.link.dropVideo(app.VIDEO_ID); } catch (e) { /* gone */ }
    };

    /** report.preview arguments for the error on screen (code, the text the user saw, the item). */
    function reportArgs() {
        const e = m.error || {};
        return { kind: 'error', origin: 'player', error: { code: 'player.error:' + (e.code || 'internal'), cause: e.cause, op: 'player.' + m.phase, screen: 'player', at: m.errorAt || Date.now(), title: (args.title || '') + (args.item && args.item.episode !== undefined ? ' · S' + args.item.season + 'E' + args.item.episode : ''), message: statusText(), detail: e.detail || e.message } };
    }
    scr.reportArgs = reportArgs;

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
        if (m.error && !m.reopening) {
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
        const w = waitText();
        if (w) return w;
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
        // an error or the stall notice: its own short row, so «Повторить» and «Сообщить разработчику» never
        // leave the layer (RU/EN, movie/series, every mode: player_trouble.test.js)
        const trouble = !!m.error || stalled() || !!(m.reopening && m.reopening.trouble);
        scr.initialFocus = trouble ? 'pl:retry' : 'pl:toggle';
        const row = ui.Row({ key: 'pl:ctl', gap: t.space(1.5), align: 'center', focusScope: 'pl:ctl', justify: 'center' });
        const b = (key, label, onPress, variant, extra) => row.add(kit.button(ctx, Object.assign({ key: key, label: label, variant: variant || 'secondary', onPress: onPress }, extra || {})));
        // optional controls: only while the row has room for them
        const width = n => Math.max(n.props.minWidth || 0, Math.ceil(ctx.text.measure(n.props.label, t.type.bodyStrong)) + 2 * t.space(4)) + t.space(1.5);
        const add = (key, label, fn) => {
            const used = row.children.reduce((sum, n) => sum + width(n), 0);
            if (used + width({ props: { label: label } }) <= W - 2 * t.space(4)) b(key, label, fn);
        };
        const tracks = (m.info && m.info.audio) || [];
        b('pl:back', app.t('common.back'), () => app.host.back('button'));
        if (trouble) {
            b('pl:retry', app.t('common.retry'), () => reopen(null), 'primary', { disabled: !!m.reopening, autofocus: true });
            // ADR-0028: the error state is persistent UI; the button only while parked (kit.canReport)
            if (m.error && !m.reopening && kit.canReport(app)) b('pl:report', app.t('report.button'), () => app.openReport(reportArgs()));
            if (!m.error) b('pl:toggle', app.t(playing ? 'player.pause' : 'player.play'), toggle);
            // another track or episode may be the way out
            if (tracks.length > 1 && !m.reopening) add('pl:audio', audioLabel(), nextAudio);
            if (nextItem()) add('pl:next', app.t('player.next'), playNext);
            return row;
        }
        b('pl:rew2', app.t('player.back10', { n: seekBig() }), () => seek(-seekBig()));
        b('pl:rew', app.t('player.back10', { n: seekSmall() }), () => seek(-seekSmall()));
        b('pl:toggle', app.t(playing ? 'player.pause' : 'player.play'), toggle, 'primary', { minWidth: 180 });
        b('pl:fwd', app.t('player.fwd10', { n: seekSmall() }), () => seek(seekSmall()));
        b('pl:fwd2', app.t('player.fwd10', { n: seekBig() }), () => seek(seekBig()));
        if (tracks.length > 1) b('pl:audio', audioLabel(), nextAudio);
        const subs = (m.info && m.info.subs) || [];
        if (nextItem()) b('pl:next', app.t('player.next'), playNext);
        if (subs.length) add('pl:subs', app.t('player.subs', { v: app.t(m.subsOn ? 'common.on' : 'common.off') }), () => { m.subsOn = !m.subsOn; rebuild(); });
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
                ui.Text({ key: 'pl:podcast:title', text: args.title || '', style: t.type.hero, color: t.colors.text, width: W - pw - t.space(20) }),
                // the same waiting / stall line as the picture's status (the top bar shows the driving reason)
                ui.Text({ key: 'pl:podcast:status', text: waitText() || ' ', style: t.type.secondary, color: t.colors.warning, visible: !!waitText(), width: W - pw - t.space(20) })));
            st.add(pc);
        }
        // mode 3: its off switch sits in the top bar, where no set of controls can push it off the layer
        const off = app.settings && app.settings['playback.drivingMode'] === 'videoForPassengers' ? ui.Button({ key: 'pl:vimOff', label: app.t('player.vimOff'), variant: 'secondary', onPress: vimOff }, t) : null;
        const textW = W - t.space(8) - (off ? Math.ceil(ctx.text.measure(off.props.label, t.type.bodyStrong)) + t.space(8) + t.space(3) : 0);
        const topBar = ui.Row({ key: 'pl:top', alignY: 'start', width: W, background: t.colors.scrim, padding: [t.space(2), t.space(4)], gap: t.space(3), align: 'center' });
        const head = ui.Column({ key: 'pl:head', width: textW, gap: t.space(0.5) });
        head.add(ui.Text({ key: 'pl:title', text: (args.title || '') + (args.item && args.item.episode !== undefined ? ' · S' + args.item.season + 'E' + args.item.episode : ''), style: t.type.bodyStrong, color: t.colors.text, width: textW }));
        const s = statusText();
        head.add(ui.Text({ key: 'pl:status', text: s || ' ', style: t.type.secondary, color: m.error && !m.reopening ? t.colors.danger : t.colors.warning, visible: !!s, width: textW }));
        topBar.add(head, off);
        st.add(topBar, bottom(ctx, W));
        return kit.frame(ctx, null, st);
    };
    return scr;
}

module.exports = { playerScreen: playerScreen, SAVE_EVERY_MS: SAVE_EVERY_MS, STALL_MS: STALL_MS };
