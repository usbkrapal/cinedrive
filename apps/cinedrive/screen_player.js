// SPDX-License-Identifier: MIT
'use strict';
// Player screen (ARCHITECTURE §5.3, docs/PLAYER_CLIENT.md, ADR-0017, ADR-0020).
//   1. Core prepared the session (playback.prepare) and sent it to the player on player-ctl.sock; here the
//      UI connects to player.sock and opens it with the one-use token: open {session, startMs, autoplay}.
//   2. The player's 'video' event names its MGVF file; the UI sends VIDEO (13) for it and draws op 19 in a
//      Video node only while the drive decision allows a picture. The gate closing removes op 19 in the
//      next frame and sends video {on:false} (the player stops decoding); audio goes on or pauses by mode.
//   3. OSD over the picture (drawn after op 19; look and auto-hide: player_osd.js): title, status (buffering,
//      errors, the driving message), progress with times, seeking (player_seek.js), play/pause,
//      audio list (player_tracks.js; another track re-opens the file through a fresh session), subtitles (only when the
//      player reports any), next episode. Without a picture (audio only while moving, or not yet armed): the podcast view.
//   4. Progress: library.progress.save every 10 s while playing ({durable: false}, ADR-0034) and on pause,
//      stop, end and leaving (durable).
//   5. Film sound (0.1.7, ADR-0004 rev 5): the player writes one PCM stream into the car's sound system; the session is
//      opened with audioRoute 'pcm' (hello cap pcm_out) and bindPcmToPlayer (packages/platform/pcm_bridge.js) gets the
//      car's route (app.pcmRoute, one per UI process) and switches the player's output on and off. No MediaPlayer cuts,
//      no fallback, no setting: when PCM cannot work the film plays silent and one line names why («Нет звука: …», the
//      table in player_schemas.PCM_FAILURES), shown when no error, wait or driving text is; an unknown reason also offers
//      «Сообщить разработчику» (pl:soundReport) while parked. A per-route A/V offset (PCM_OFFSET_MS, 0 until a car report)
//      is sent after the route succeeds. Its facts stay in app.soundStats for a report (the `pcm:` line).
//   6. Waiting is never silent: the status names the stage and its seconds, ticking once a second
//      («Подключение к TorrServer… 25 с», «Переподключение (попытка 3)… 4 с», «Буферизация 40% · 6 с»),
//      from the player's `progress` event when it sends one (docs/PLAYER.md §7), else from its states.
//      STALL_MS without media (from the open until the first picture/sound, later since the film stopped)
//      shows «TorrServer не отдаёт данные N с» with «Повторить» and «Назад»; nothing is canceled by itself.
//      While the film plays from its buffer a reconnect shows nothing (player_outage.js); when the link has been away
//      for STALL_MS by the time the film stops, the card with «Повторить» is there at once.
//      The podcast view (no picture while moving) shows the same line.
//   7. One connection, several sessions: the old session's last events can still arrive after open() was
//      called, and even after its reply (the player queues events apart from replies). 'Resolving' is the
//      first event of every session, so it drops whatever the old one left on screen.
//   8. After a Core restart «Повторить», another track and player_outage.js (by itself) open the same file of the same
//      release again (args.release). `expired`: it is gone; the sources of the same item open, nothing starts by
//      itself, the one chosen goes on from the current position (searchAgain).
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const playerOsd = require('./player_osd');
const { createOutage } = require('./player_outage');
const { createSeek, END_MS } = require('./player_seek');
const T = require('./audio_tracks');
const { firstFocus } = require('./player_tracks');
const { createCancelSource } = require('../../packages/networking/cancel_token');
const { bindPcmToPlayer } = require('../../packages/platform/pcm_bridge');
const P = require('../../packages/player_client/player_schemas');

const SAVE_EVERY_MS = 10000;
const STALL_MS = 45000;          // no media this long: the «TorrServer не отдаёт данные» notice
const TICK_MS = 1000;            // the waiting seconds on screen
// what the player is waiting for, by state (the `progress` event names it directly when present)
const WAIT_KIND = { Resolving: 'connecting', Connecting: 'connecting', Reconnecting: 'reconnecting', Buffering: 'buffering', Seeking: 'buffering' };
// media has arrived once the player reached one of these
const MEDIA_STATES = ['Ready', 'Playing', 'Paused', 'Ended'];
// The player has accepted the file: every codec is refused before (native resolve(), connect_session())
const ACCEPTED = ['Buffering', 'Ready', 'Playing', 'Paused', 'Seeking'];
// States in which the player takes `pause` (docs/PLAYER.md §state table); in Resolving, Connecting, Seeking and
// Reconnecting `pause` is a no-op there, so a moving pause is (re)sent once the player is back in one of these.
const PAUSABLE = ['Ready', 'Playing', 'Buffering'];
const SOUNDING = ['Playing', 'Buffering'];
const SILENT = ['Paused', 'Ended', 'Idle', 'Error'];
const PAUSE_AGAIN_MS = 1000;
// States on the way to Playing or Paused: the play/pause button keeps its face (a seek does not flip it twice)
const PASSING = ['Resolving', 'Connecting', 'Buffering', 'Ready', 'Seeking', 'Reconnecting'];
// A session that opens refuses a seek (native state.c)
const OPENING = ['Resolving', 'Connecting'];
// A seek from the end leads through these: the film goes on in the same session
const LEFT_END = ['Seeking', 'Buffering', 'Playing', 'Paused'];
// The A/V offset of each PCM route, sent after it succeeds (protocol `offset`). 0 until the owner's car report says more.
const PCM_OFFSET_MS = { media_sink: 0, carlife: 0 };
const SUB_STATES = { Buffering: 'player.buffering', Connecting: 'player.connecting', Resolving: 'player.connecting', Reconnecting: 'player.reconnecting', Seeking: 'player.buffering' };

function playerScreen(app, args) {
    const m = {
        sound: 'off',        // onSound state of the bridge
        soundInfo: null,     // ... with its reason when failed: {code, err?, detail?}; soundAt: when
        errorAt: 0,          // when m.error was set (ms): the report's error time
        phase: 'connecting', state: 'Idle', posMs: args.startMs || 0, durationMs: (args.durationMs || null), info: null, videoPath: null,
        error: null, routePaused: false /* a call or another source took the car's sound: paused until «Пуск» */, audioTrack: null /* info.audio[].index */, audioPos: null /* its place in info.audio: what open takes */, subsOn: false, lastSaveAt: 0, lastSavedPos: -1,
        movingPaused: args.movingPaused === true, // the driving rules stopped the film (or its start, also while the sources screen prepared it): paused until «Пуск»
        pausing: false,      // the car (driving, a call) stopped it and the player has not paused it yet: no sound, whatever it says
        playCmd: null,       // «Пуск» on a paused film, until the player plays: {settled, paused: a later pause was answered}
        endStopped: false,   // the car drove in «Пауза» since the episode ended
        reopening: null,     // «Повторить» / another audio track while playback.prepare runs: {since, trouble, cancel}
        // waiting: openAt (this session's open), gotMedia, wait {kind, since, attempt, percent}, stallShown
        openAt: null, gotMedia: false, wait: null, stallShown: false,
        lostAt: null, release: args.release, relayRun: args.relayRun,       // player_outage.js
        bufferedMs: 0, wantPlay: true,       // wantPlay: the button shows «pause» (and pauses)
        opening: null,       // the session being opened, until its 'Resolving': {replied, autoplay}
        list: null,          // the audio list is open: {message}
        tracksSeen: false,   // the first `info` was looked at (language setting, a default track the player cannot play)
        tracksDue: false,    // ... it came, but the player has not accepted the file yet
        byPlayer: false,     // the player picked the track at open (audioLangs, 0.1.5)
        picked: null,        // the user chose a track in the list: {lang}
        before: null         // another track is being opened: {track, pos, play, picked} to go back to when the player refuses it
    };
    const scr = { id: 'player', initialFocus: 'pl:toggle', model: m, quietTouch: true };
    let client = null, offs = [], audioBind = null, alive = true, ticker = null, nextTimer = null, pauseTimer = null;
    const seekSmall = () => (app.settings && app.settings['player.seekStepS']) || 10;
    const seekBig = () => (seekSmall() >= 30 ? 60 : 30);

    /** The panels may hide: playing with a picture and nothing to tell the user. */
    function canHide() {
        return alive && !m.scrub && m.phase === 'open' && m.state === 'Playing' && !m.error && !m.reopening && !m.wait && !stalled() && !!m.videoPath && pictureAllowed();
    }
    const osd = playerOsd.createOsd({ app: app, screen: scr, canHide: canHide, notice: () => (canHide() ? statusText() : '') });
    scr.osd = osd;
    // -10 / +10, the progress line by touch and knob (player_seek.js); the line works where those buttons are shown
    const seeker = createSeek({ app: app, screen: scr, model: m, canSeek: () => alive && m.durationMs > 0 && !trouble(), ready: () => !oldSession() && OPENING.indexOf(m.state) < 0, cmd: (n, a) => cmd(n, a), update: () => updateTime() });
    scr.onInput = ev => seeker.onInput(ev) || osd.onInput(ev);
    scr.onBack = source => {
        if (m.list && source !== 'next' && source !== 'expired' && source !== 'sources') { closeList(); return true; }
        return seeker.onBack(source);
    };
    scr.onVisible = osd.show;                // the app is on the screen again (HMI Back / Home, a popup)
    scr.onRefreshed = osd.onRefreshed;

    const outage = createOutage({ app: app, model: m, prepare: signal => app.call('playback.prepare', prepareArgs(), { signal: signal }),
        open: r => { prepared(r); open(r.session, Math.round(m.posMs), m.audioPos, () => m.wantPlay); } });

    function decision() { return app.drive.decision(); }
    function pictureAllowed() { return decision().video === true; }

    /* ---------- player connection ---------- */
    function on(ev, fn) { client.on(ev, fn); offs.push(() => client.removeListener(ev, fn)); }
    function detach() { offs.forEach(f => { try { f(); } catch (e) { /* gone */ } }); offs = []; if (audioBind) { audioBind.unbind(); audioBind = null; m.sound = 'off'; } }

    /** The wish to play a re-opened session takes over: a pause (the user's, a call's) stays one; after an error, the end
     *  or before the first session it plays. */
    function wish() { return ['Idle', 'Error', 'Ended'].indexOf(m.state) >= 0 || m.wantPlay; }
    function open(session, startMs, audioPos, play) {
        m.phase = 'connecting'; m.error = null; m.errorAt = 0;
        m.openAt = app.now(); m.gotMedia = false; m.stallShown = false;
        outage.found();
        const op = m.opening = { replied: false, autoplay: true };
        m.wait = { kind: 'connecting', since: m.openAt, attempt: 1, percent: null };
        startMs = seeker.newSession(startMs);
        startTick();
        rebuild();
        return app.track(app.player.ensure().then(c => {
            if (!alive) return null;
            if (client !== c) { detach(); client = c; wire(); }
            // Every open comes through here (a start, «Повторить», another track or language, a Core recovery). What the car
            // stopped, driving in «Пауза» or a call, also while this session was prepared, is opened paused.
            op.autoplay = m.wantPlay = decision().audio === 'play' && !m.movingPaused && !m.routePaused && (play === undefined ? wish() : play());
            m.playCmd = null;
            m.pausing = m.movingPaused || m.routePaused;              // an old session the player never paused ends here
            holdSound();
            const a = { session: session, startMs: startMs || 0, autoplay: op.autoplay };
            const langs = audioPos == null ? T.openLangs(c, wantedLang()) : null;
            m.byPlayer = !!langs;
            if (langs) a.audioLangs = langs; else if (audioPos != null) a.audioTrack = audioPos;
            // 0.1.7: the film's sound is the player's PCM stream (a player without it plays silent, the notice says why)
            if (P.hasCap(c.hello, 'pcm_out')) a.audioRoute = 'pcm';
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
        m.wantPlay = m.opening.autoplay;         // the old session's last states (Idle) are not the new one's wish
        m.opening = null;
        m.error = null; m.errorAt = 0;
        m.gotMedia = false;
        outage.found();
        m.wait = { kind: 'connecting', since: m.openAt, attempt: 1, percent: null };
        if (m.phase === 'ended') m.phase = 'open';
        realignTick();
    }
    function wire() {
        on('state', ev => {
            const prev = m.state;
            m.state = ev.state;
            if (ev.state === 'Resolving' && m.opening) sessionStarted();
            if (ev.state === 'Playing' && prev !== 'Playing') { m.playCmd = null; if (!mustPause()) m.routePaused = m.movingPaused = false; }
            if (oldSession() && (ev.state === 'Error' || ev.state === 'Ended')) return;
            if (m.phase === 'ended' && LEFT_END.indexOf(ev.state) >= 0) leftEnd();
            if (PASSING.indexOf(ev.state) < 0 && ev.state !== 'Error' && !oldSession()) m.wantPlay = ev.state === 'Playing';
            if (SILENT.indexOf(ev.state) >= 0 && !m.opening && !m.playCmd) m.pausing = false;
            holdSound();
            setWaitFromState(ev.state);
            if (ev.state === 'Ended') { m.phase = 'ended'; save(true); onEnded(); }
            if (ev.state === 'Paused' && prev !== 'Paused') save(true);
            if (ev.state === 'Error' && !m.error) setError({ code: ev.reason || 'internal' });
            if (ev.state === 'Error' && m.before && m.error.code === 'unsupported_audio_codec' && !m.reopening) { trackBack(); return; }
            if (MEDIA_STATES.indexOf(ev.state) >= 0) m.before = null;
            if (m.tracksDue) onTracks();
            // back to playing (after Reconnecting, Seeking, Suspended ...) while «Пауза» holds: pause again
            if (SOUNDING.indexOf(ev.state) >= 0 && sessionLive() && mustPause()) pauseForDriving();
            seeker.onState();
            outage.check();
            rebuild();
        });
        on('time', ev => {
            const known = m.durationMs > 0;
            m.posMs = seeker.onTime(ev.posMs);
            m.bufferedMs = seeker.pending() ? 0 : ev.bufferedMs || 0;          // ms ahead of the position
            if (ev.durationMs != null) m.durationMs = ev.durationMs;
            outage.onTime();
            if (known !== m.durationMs > 0) rebuild(); else updateTime();      // the line takes input only with a duration
            if (m.state === 'Playing' && app.now() - m.lastSaveAt >= SAVE_EVERY_MS) save(false);
        });
        on('info', ev => { m.info = ev; if (ev.durationMs != null) m.durationMs = ev.durationMs; onTracks(); rebuild(); });
        on('video', ev => {
            m.videoPath = ev.path;
            try { if (app.link.setVideo) app.link.setVideo(app.VIDEO_ID, ev.path); } catch (e) { app.log.warn('VIDEO: ' + e.message); }
            rebuild();
        });
        on('playerError', ev => { if (oldSession()) return; setError(ev); rebuild(); });
        // 0.1.3 players: {stage: connecting|reconnecting|buffering, attempt, waitedMs, bytes, percent?}
        on('progress', ev => onProgress(ev));
        on('flags', ev => {
            if (!ev || !ev.flags || ev.flags.reconnecting) return;
            outage.found();
            if (m.wait && m.wait.kind === 'reconnecting') { setWaitFromState(m.state, true); rebuild(); }
        });
        on('close', () => { if (!alive) return; setError({ code: 'player_down' }); m.phase = 'error'; detach(); client = null; rebuild(); });
        if (app.platform && app.platform.createPcmRoute) {
            try {
                if (!app.pcmRoute) app.pcmRoute = app.platform.createPcmRoute();
                if (!app.pcm) app.pcm = { device: null, cardConflict: false };       // per UI process: the last good device, no more cards
                audioBind = bindPcmToPlayer(app.pcmRoute, client, {
                    log: app.log, previous: app.soundStats ? app.soundStats.sessionLines() : [],
                    proc: app.pcm, preferred: app.pcm.device, offsets: PCM_OFFSET_MS,
                    onDevice: d => { app.pcmDevice = d; },
                    onError: e => app.log.warn('car audio: ' + e.code),
                    onSound: s => { m.sound = s.state; m.soundInfo = s.state === 'failed' ? s : null; m.soundAt = Date.now(); rebuild(); },
                    wishes: () => m.wantPlay,
                    // as driving in «Пауза»: no sound until the player is paused, then until «Пуск»; a session being prepared too
                    onRouteLost: reason => {
                        m.routePaused = m.pausing = true;
                        m.wantPlay = false;
                        holdSound();
                        repeatPause();
                        app.toast(app.t(reason === 'sound_stalled' ? 'player.soundStalled' : 'player.pause'));
                        rebuild();
                    }
                });
                app.soundStats = audioBind;
                holdSound();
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
        // code, detail and cause (safe fields; never the exception message): «upstream torrserver:x HTTP 500» is
        // KNOWN, «not_configured torrserver» names TorrServer, and the report carries the detail
        const err = { code: (e && typeof e.code === 'string' && e.code) || 'internal' };
        if (e && e.detail) err.detail = String(e.detail).slice(0, 200);
        if (e && typeof e.cause === 'string') err.cause = e.cause;
        setError(err);
        applyGate(false);                                // driving may have begun while the open was under way
        outage.failed();
        rebuild();
    }
    function cmd(name, a) {
        if (!client) return Promise.resolve(null);
        let p;
        try { p = a === undefined ? client[name]() : client[name](a); } catch (e) { p = Promise.reject(e); }
        return app.track(Promise.resolve(p).catch(e => { kit.toastError(app, e, 'player.' + name); return null; }));
    }

    /* ---------- waiting: stage, seconds, the stall notice ---------- */
    function setWaitFromState(state, force) {
        if (MEDIA_STATES.indexOf(state) >= 0) m.gotMedia = true;
        const kind = WAIT_KIND[state] || null;
        if (!kind) { m.wait = null; return; }
        if (force || !m.wait || m.wait.kind !== kind) { m.wait = { kind: kind, since: m.wait && m.gotMedia ? m.wait.since : app.now(), attempt: (m.wait && m.wait.attempt) || 1, percent: null }; realignTick(); }
    }
    function onProgress(ev) {
        if (!alive || !ev || !WAIT_KIND_OK[ev.stage] || m.error || m.phase === 'ended') return;
        const waited = Math.max(0, +ev.waitedMs || 0);
        if (ev.stage === 'reconnecting') outage.lost(waited); else outage.found();
        // the film plays from its buffer or is paused: a reconnect in the background, or a late event for a wait already over
        if (m.phase === 'open' && !WAIT_KIND[m.state]) return;
        // once the film has run, one wait counts from where it stopped, whatever the player does about it
        m.wait = { kind: ev.stage, since: m.wait && m.gotMedia ? m.wait.since : app.now() - waited, attempt: ev.attempt > 0 ? ev.attempt : 1, percent: ev.percent != null ? ev.percent : null };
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
    function stalled() { return stallMs() >= STALL_MS || outOfBuffer(); }
    /** The film stopped after the link had been away for STALL_MS: no need to wait as long again for «Повторить». */
    function outOfBuffer() { return !!m.wait && m.gotMedia && m.lostAt != null && m.wait.since - m.lostAt >= STALL_MS && !m.reopening && !m.error && m.phase === 'open'; }
    const secs = ms => Math.max(0, Math.floor(ms / 1000));
    function waitText() {
        if (m.reopening) return app.t('player.reopening', { s: secs(app.now() - m.reopening.since) });
        if (m.error || m.phase === 'ended') return '';
        if (stallMs() >= STALL_MS) return app.t('player.stalled', { s: secs(stallMs()) });
        const w = m.wait;
        if (!w) return '';
        const s = secs(app.now() - w.since);
        if (w.kind === 'connecting') return app.t('player.connectingTs', { s: s });
        if (w.kind === 'reconnecting') return app.t('player.reconnectingN', { n: w.attempt, s: s });
        return w.percent != null ? app.t('player.bufferingPct', { p: Math.round(w.percent), s: s }) : app.t('player.bufferingS', { s: s });
    }
    /** The sound's own trouble; never an error: the film goes on. */
    function soundText() {
        if (m.error || m.reopening || m.phase !== 'open') return '';
        return m.sound === 'recovering' ? app.t('player.soundRestoring') : m.sound === 'failed' ? soundFailure().text : '';
    }
    /** Why there is no sound (player_schemas.PCM_FAILURES): {text, code, report: an unknown reason, the report button}. */
    function soundFailure() {
        const i = m.soundInfo || {}, code = typeof i.code === 'string' && /^[a-z0-9_]{1,32}$/.test(i.code) ? i.code : 'internal';
        let key = null;
        if (code === 'old_player') key = 'soundOldPlayer';
        else if (/^audio_/.test(code) || code === 'car_holds_sound') key = 'soundRouteRefused';
        else if (Object.prototype.hasOwnProperty.call(P.PCM_FAILURES, code)) key = P.pcmFailure(code, i.err).key;
        if (key === 'soundRestoring') key = null;                    // write failures that did not stop: a fault of its own
        return key ? { text: app.t('player.' + key), code: code, report: false } : { text: app.t('player.soundError', { code: code }), code: code, report: true };
    }
    /** An unknown sound failure is the line on screen, parked: «Сообщить разработчику» (pl:soundReport) beside it,
     *  the normal controls stay (player_osd build(): v.report). */
    function soundReport() {
        return m.sound === 'failed' && !trouble() && m.phase === 'open' && !m.error && soundFailure().report && kit.canReport(app) && statusText() === soundText();
    }
    function soundReportArgs() {
        const f = soundFailure(), i = m.soundInfo || {};
        return { kind: 'error', origin: 'player', error: { code: 'player.sound:' + f.code, op: 'player.sound', screen: 'player', at: m.soundAt || Date.now(), title: (args.title || '') + (args.item && args.item.episode !== undefined ? ' · S' + args.item.season + 'E' + args.item.episode : ''), message: f.text, detail: i.err !== undefined ? 'err ' + i.err : i.detail } };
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
        if (osd.hidden()) { rebuild(); return; }          // something to tell: the panels come back
        playerOsd.updateStatus(app.host, statusText(), statusQuiet(), trouble());
        const s = statusText(), n = app.host.scene.find('pl:status'), pn = app.host.scene.find('pl:podcast:status');
        if (n) n.set({ text: s || ' ', visible: !!s });
        if (pn) { const w = podcastText(); pn.set({ text: w || ' ', visible: !!w }); }
        app.host.invalidate();
    }
    scr.tick = tick;

    /* ---------- park gate (ADR-0020) ---------- */
    function mustPause() { return m.pausing || decision().audio === 'pause'; }
    /** The car's sound follows the gate, not the player: off in this tick, whatever the player does or answers. */
    function holdSound() {
        if (decision().audio === 'pause') {
            if (m.opening || m.playCmd || SILENT.indexOf(m.state) < 0) m.pausing = true;
            m.endStopped = true;
            // also a film that only waits to play (an error, a session being prepared): parked again it needs «Пуск»
            if (m.pausing || (m.reopening ? wish() : m.wantPlay)) m.movingPaused = true;
        }
        if (audioBind) audioBind.hold(mustPause());
    }
    function pauseForDriving() {
        if (!m.routePaused || decision().audio === 'pause') m.movingPaused = true;
        if (PAUSABLE.indexOf(m.state) >= 0 || m.playCmd) { cmd('pause'); save(true); }
        repeatPause();
    }
    /** Repeated until the player is paused; parked again (the call over) before that, it still ends paused. */
    function repeatPause() {
        if (pauseTimer || !m.pausing) return;
        let busy = false;
        const again = () => {
            pauseTimer = null;
            if (!alive || !m.pausing) return;
            const p = m.playCmd;
            // the player has answered the late «Пуск» and a pause after it, and a second later it is still paused
            if (p && p.paused && SILENT.indexOf(m.state) >= 0) { m.playCmd = null; m.pausing = false; holdSound(); rebuild(); return; }
            if (client && !busy && (PAUSABLE.indexOf(m.state) >= 0 || p) && sessionLive()) {
                const late = !!p && p.settled, done = e => { busy = false; if (late && !(e && e.code === 'ETIMEDOUT')) p.paused = true; };
                busy = true;
                try { Promise.resolve(client.pause()).then(() => done(), done); } catch (e) { done(e); }       // no toast each time
            }
            arm();
        };
        const arm = () => { pauseTimer = app.timers.setTimeout(again, PAUSE_AGAIN_MS); if (pauseTimer && pauseTimer.unref) pauseTimer.unref(); };
        arm();
    }
    /** A session that sounds or may sound again, also after a failed re-open left the old one playing. */
    function sessionLive() { return m.phase === 'open' || (m.phase === 'error' && ['Idle', 'Error', 'Ended', 'Paused'].indexOf(m.state) < 0); }
    function applyGate(initial) {
        const d = decision();
        holdSound();                                     // first, and in every phase
        const node = app.host.scene.find('pl:video');
        const show = d.video === true && !!m.videoPath;
        if (node && node.props.active !== show) node.set({ active: show });      // op 19 leaves in the next frame
        if (client && sessionLive()) {
            cmd('video', d.video === true);
            // any state that is or may become sound: pause now if the player takes it, else when it is back
            // in Playing/Buffering (the 'state' handler); Paused, Ended, Idle and Error stay as they are
            if (mustPause() && (initial || m.playCmd || SILENT.indexOf(m.state) < 0)) pauseForDriving();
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
        // ADR-0034: the periodic save while playing is not fsynced on Core's loop; pause, stop, end, leave are
        if (!force) a.durable = false;
        if (args.posterPath) a.posterPath = args.posterPath;
        if (args.year) a.year = args.year;
        app.call('library.progress.save', a).catch(e => app.log.warn('progress.save: ' + (e && e.code)));
    }
    scr.save = save;

    /* ---------- actions ---------- */
    function toggle() {
        // on the way (seeking, buffering) the player only records the wish, no state event follows: show it here
        const want = on => { if (m.opening) m.opening.autoplay = on; if (m.opening || m.reopening || PASSING.indexOf(m.state) >= 0) { m.wantPlay = on; rebuild(); } };
        if ((m.state === 'Playing' && !oldSession()) || (m.wantPlay && m.phase !== 'ended')) { want(false); cmd('pause'); return; }
        if (decision().audio === 'pause' && !pictureAllowed()) { app.toast(app.t('player.pausedMoving')); return; }
        m.movingPaused = m.pausing = m.routePaused = false;
        holdSound();
        want(true);
        if (outage.due()) { m.wantPlay = true; outage.check(); }
        if (m.phase === 'ended') { seeker.to(0).then(() => (m.movingPaused || m.routePaused ? null : cmd('play'))); m.phase = 'open'; m.wantPlay = true; return; }
        const p = m.state === 'Paused' ? { settled: false, paused: false } : null;
        m.playCmd = p;
        // a refusal leaves the film paused; without an answer the player may still carry it out
        try { app.track(Promise.resolve(client ? client.play() : null).then(() => { if (p) p.settled = true; }, e => { if (p) p.settled = true; if (p && m.playCmd === p && !m.pausing && e && e.code !== 'ETIMEDOUT') m.playCmd = null; kit.toastError(app, e, 'player.play'); })); } catch (e) { m.playCmd = null; kit.toastError(app, e, 'player.play'); }
    }
    /** Another audio track (info.audio[].index) or a retry (null): a new session for the same file from the current
     *  position. auto: the language setting asked for it; when it fails the film goes on as it is. play: see open(). */
    function reopen(audioTrack, auto, play) {
        if (m.reopening) return;
        outage.yieldTo();
        const cancel = createCancelSource(), ro = { since: app.now(), trouble: !!m.error || stalled(), cancel: cancel, track: audioTrack };
        m.reopening = ro;        // m.phase stays: the old session may still sound and must follow the park gate
        realignTick();
        rebuild();
        save(true);
        app.call('playback.prepare', prepareArgs(), { signal: cancel.token }).then(r => {
            m.reopening = null;
            if (!alive) return null;
            if (r.status !== 'ready') throw Object.assign(new Error('choose_file'), { code: 'not_found' });
            prepared(r);
            if (audioTrack != null) {
                const at = ((m.info && m.info.audio) || []).findIndex(x => x.index === audioTrack);
                if (at >= 0) {
                    m.before = m.error ? null : { track: m.audioTrack, pos: m.audioPos, play: wish(), picked: ro.picked || null };
                    m.audioTrack = audioTrack; m.audioPos = at;
                }
            }
            return open(r.session, r.startMs, m.audioPos, play);
        }).catch(e => {
            m.reopening = null;
            if (alive && auto && sessionLive()) { app.log.warn('audio track by language: ' + (e && e.code)); app.toast(app.t('audio.switchFailed'), 4000); outage.failed(); rebuild(); return; }
            if (alive && e && e.code === 'expired' && args.item && app.host.topScreen() === scr && !app.drive.restricted()) searchAgain(); else fail(e);
        });
    }
    /** The file on the screen again, from here; release: also when Core was restarted and no longer knows the source. */
    function prepareArgs() {
        const a = { sourceId: args.sourceId, item: args.item, title: args.title, startMs: Math.round(m.posMs), consentKeyedLink: args.consent === true };
        if (args.file && args.file.fileIndex) { a.fileIndex = args.file.fileIndex; if (m.release) a.release = m.release; }
        if (args.posterPath) a.posterPath = args.posterPath;
        return a;
    }
    function prepared(r) { if (r.release) m.release = r.release; m.relayRun = r.relayRun; outage.reset(); }
    /** The player refused the track it was switched to (some AAC configurations): the one before it plays again. */
    function trackBack() {
        const b = m.before;
        m.before = null; m.error = null; m.errorAt = 0;
        m.audioTrack = b.track; m.audioPos = b.pos; m.picked = b.picked; m.wantPlay = b.play;
        app.toast(app.t('audio.switchFailed'), 4000);
        reopen(null, false, () => m.wantPlay);
    }
    /** What the next start must match (dub_text.pickLike) and what its player gets: the language the user chose in the list,
     *  here or in an episode before. One that only plays because the wanted track cannot is no wish: neither counts. */
    function like() {
        const cur = currentTrack(), heard = cur ? T.langCode(cur.lang) : null, want = wantedLang(), s = args.source || {};
        const lang = m.picked || !want || want === heard ? heard : null;
        return { like: { sourceId: args.sourceId, fileIndex: args.file && args.file.fileIndex, title: s.title, tracker: s.tracker, dub: s.dub, lang: lang }, trackLang: m.picked ? m.picked.lang || undefined : args.trackLang, tracksTold: m.tracksTold || args.tracksTold };
    }
    /** The release is gone: the sources of this film, the one the user picks goes on from here. Nothing starts by itself
     *  (another release or dubbing is the user's choice). In motion under the rule of findOther(). */
    function searchAgain() {
        const host = app.host, a = { item: args.item, title: args.title, year: args.year, posterPath: args.posterPath, autoplay: false, resume: true, startMs: Math.max(0, Math.round(m.posMs)), details: args.details };
        host.back('expired');                                    // this player screen (saves the position, stops the session)
        const top = host.topScreen();
        if (top && top.id === 'sources') host.back('expired');   // its list is expired too
        try {
            app.open('sources', a);
            app.toast(app.t('player.searchAgain'), 4000);
        } catch (e) {
            app.log.error('sources after expired: ' + (e && e.stack || e));
            kit.toastError(app, { code: 'ui_build', detail: String(e && e.message || e).slice(0, 200) }, 'app.open:sources', null, 4000);
        }
    }
    scr.reopen = reopen;
    /** «Повторить»: after an error or a pause by the car it is also «Пуск», for a try by itself too (Core is still away). */
    function retry() { if (decision().audio === 'play') { m.wantPlay = wish(); if (m.wantPlay) m.movingPaused = m.routePaused = false; } reopen(null); }

    /* ---------- audio tracks ---------- */
    const tracks = () => (m.info && m.info.audio) || [];
    const currentTrack = () => T.current(tracks(), m.reopening && m.reopening.track != null ? m.reopening.track : m.audioTrack);
    function openList(message, auto) {
        m.list = { message: message || '', auto: auto === true };
        osd.show();                              // rebuilds
        app.host.focus.focus(firstFocus(tracks(), currentTrack()), 'open');
    }
    function closeList() {
        const to = m.list.auto ? 'pl:toggle' : 'pl:audio';
        m.list = null;
        osd.show();
        app.host.focus.focus(to, 'close');
    }
    function pickTrack(tr) {
        if (!T.playable(tr)) { app.toast(app.t('audio.unsupportedToast', { codec: T.codecName(tr) }), 3500); return; }
        if (m.reopening) { app.toast(waitText()); return; }
        const same = tr === currentTrack() && !m.error;
        const was = m.picked;
        m.picked = { lang: T.langCode(tr.lang) };
        closeList();
        if (!same) { reopen(tr.index); if (m.reopening) m.reopening.picked = was; }
    }
    /** Where another source goes on: here, after the end from the start. */
    function place() { return m.phase === 'ended' || (m.durationMs > 0 && m.posMs >= m.durationMs - END_MS) ? 0 : Math.max(0, Math.round(m.posMs)); }
    /** «Найти другую озвучку»: the sources of this film, which then goes on from here. Looking for sources is a search:
     *  in motion under the rule of Search and Settings (ADR-0020 rev 4). */
    function findOther() {
        if (app.drive.restricted()) { app.toast(app.t('common.movingBlocked')); return; }
        const host = app.host, at = place();
        host.back('sources');                    // this player screen (saves the position, stops the session)
        const top = host.topScreen();
        if (top && top.id === 'sources' && top.continueAt) top.continueAt(at);
        else app.open('sources', { item: args.item, title: args.title, year: args.year, posterPath: args.posterPath, autoplay: false, resume: true, startMs: at, details: args.details });
    }
    /** The language to play: the one chosen in an episode before, else «Язык озвучки»; null: any. */
    function wantedLang() {
        const w = args.trackLang || T.wantedLang(app.settings);
        return w === 'original' ? T.langCode(args.details && args.details.originalLanguage) : w;
    }
    /** The first `info` of the film (open takes a track's place, which is known only now), once the player has accepted
     *  the file: `info` comes before a refused video codec, and then no other track helps. No playable track: at once. */
    function onTracks() {
        if (m.tracksSeen || oldSession() || !tracks().length) return;
        // the player takes no commentary by itself: then nothing is selected and it refuses the file
        const refused = m.byPlayer && tracks().some(T.playable) && !tracks().some(x => x.selected);
        m.tracksDue = !refused && tracks().some(T.playable) && (!!m.error || ACCEPTED.indexOf(m.state) < 0);
        if (m.tracksDue) return;
        m.tracksSeen = true;
        const better = m.audioTrack == null && !m.byPlayer ? T.choose(tracks(), wantedLang()) : null;
        if (better) reopen(better.index, true);
        // the file's default track, or all of them, cannot be played: say so, with the list. In motion nothing opens
        // by itself (a toast), nor for every next episode of a series that has told it once.
        const list = tracks(), def = list.filter(x => x.default)[0] || list[0], cur = better || currentTrack();
        const name = x => T.langName(app, x) + ', ' + T.codecName(x);
        const none = refused || !list.some(T.playable);
        if (!none && T.playable(def)) return;
        const msg = refused ? app.t('audio.onlyCommentary') : none ? app.t('audio.nonePlayable', { codecs: list.map(T.codecName).filter((x, i, a) => a.indexOf(x) === i).join(', ') })
            : app.t('audio.defaultUnplayable', { name: name(def), now: cur ? T.langName(app, cur) : '' });
        m.tracksTold = true;
        if (app.drive.parked() && app.host.topScreen() === scr && (none || !args.tracksTold)) openList(msg, true); else if (!args.tracksTold) app.toast(msg, 5000);
    }
    function nextItem() {
        const it = args.item;
        if (!it || it.tmdbType !== 'tv' || it.episode === undefined) return null;
        return { tmdbType: 'tv', tmdbId: it.tmdbId, season: it.season, episode: it.episode + 1 };
    }
    /** auto: the episode ended; driving in «Пауза» since then keeps the next one paused. */
    function playNext(auto) {
        const next = nextItem();
        if (!next) return;
        const host = app.host, same = like();
        host.back('next');                                       // this player screen
        const top = host.topScreen();
        if (top && top.id === 'sources') host.back('next');      // the previous episode's picker
        app.open('sources', Object.assign({ item: next, title: args.title, year: args.year, posterPath: args.posterPath, autoplay: true, resume: false, details: args.details, movingPaused: auto === true && m.endStopped }, same));
    }
    function onEnded() { stopNext(); m.endStopped = decision().audio === 'pause'; if (nextItem() && app.settings && app.settings['player.autoNext'] !== false) armNext(app.now()); }
    /** A place being chosen, the open audio list (or a seek on its way) holds the next episode back; given up, it starts after all. */
    function armNext(since) {
        nextTimer = app.timers.setTimeout(() => {
            nextTimer = null;
            if (!alive || m.phase !== 'ended' || m.reopening) return;
            if (m.scrub || m.list || seeker.sending(since)) armNext(since); else playNext(true);
        }, 1500);
    }
    function stopNext() { if (nextTimer) { app.timers.clearTimeout(nextTimer); nextTimer = null; } }
    /** Seeked back from the end: a live session again (the park gate pauses it, the panels hide, no next episode).
     *  The player keeps its wish to play (native cd_player_seek), so the button shows «pause» at once. */
    function leftEnd() { m.phase = 'open'; m.wantPlay = true; stopNext(); }

    /* ---------- lifecycle ---------- */
    scr.onShow = () => { osd.show(); if (m.phase === 'connecting' && !client && args.session) open(args.session, args.startMs); };
    const offDrive = () => app.removeListener('drive', onDrive);
    function onDrive() { applyGate(false); outage.check(); rebuild(); }
    app.on('drive', onDrive);
    scr.onPop = () => {
        alive = false;
        stopTick();
        stopNext();
        if (pauseTimer) app.timers.clearTimeout(pauseTimer);
        osd.stop();
        seeker.stop();
        if (m.reopening) m.reopening.cancel.cancel('closed');
        offDrive();
        outage.stop();
        save(true);
        if (args.onLeave) try { args.onLeave(place(), m.gotMedia); } catch (e) { app.log.error('onLeave: ' + (e && e.stack || e)); }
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
    /** In place, 4 times a second; hidden panels are not touched (the build on their return reads the model). */
    function updateTime() {
        if (osd.hidden()) return;
        playerOsd.updateProgress(app, m);
        app.host.invalidate();
    }
    /** The sound the player refused, by name («WMA»): its error's detail ("wmav2"), else the track it took; ''
     *  when unknown or when the detail names a fault of a codec it knows ("ac3 decoder_init", "aac aac_config_bad"). */
    function refusedCodec() {
        const d = String(m.error.detail || ''), tr = tracks().filter(x => x.selected)[0];
        return /^[a-z0-9_]{2,24}$/.test(d) ? T.codecName({ codec: d }) : !d && tr && tr.codec ? T.codecName(tr) : '';
    }
    function statusText() {
        const d = decision();
        if (m.error && !m.reopening) {
            const code = m.error.code, codec = code === 'unsupported_audio_codec' ? refusedCodec() : '';
            if (codec) return app.t('player.error', { msg: app.t('player.errorCode.unsupported_audio_codec.named', { codec: codec }) });
            const named = app.t('player.errorCode.' + code);
            const msg = named !== 'player.errorCode.' + code ? named : kit.errorText(app, m.error);
            // an UNKNOWN error whose report button cannot be offered now (moving, Core down): why, never a silent gap
            const why = !kit.errorInfo(app, m.error).known && !kit.canReport(app) ? ' · ' + kit.reportWhyText(app, kit.reportBlocker(app)) : '';
            return app.t('player.error', { msg: msg }) + why;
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
        return resumeText() || (SUB_STATES[m.state] ? app.t(SUB_STATES[m.state]) : soundText());
    }
    /** The film was paused by the car (a start, a call) and stays paused: what to do. */
    function resumeText() { return (m.movingPaused || m.routePaused) && (m.state === 'Paused' || (m.state === 'Ready' && !m.wantPlay)) && !m.error ? app.t('player.resumeHint') : ''; }
    /** The podcast view's line; the top bar has the driving reason. In «Пауза» while moving «Пуск» does nothing. */
    function podcastText() { return waitText() || soundText() || (m.routePaused && decision().audio === 'play' ? resumeText() : ''); }
    /** Buffering during playback shows its message only after a second: a short seek does not flash it. */
    function statusQuiet() { return !!m.wait && m.wait.kind === 'buffering' && m.gotMedia && !m.reopening && decision().video === true && app.now() - m.wait.since < TICK_MS; }
    function trouble() { return !!m.error || stalled() || !!(m.reopening && m.reopening.trouble); }
    /** «RUS 2/5»: the language and which of the tracks (several often share a language); one track: «RUS»; none: «Звук». */
    function audioLabel(tr) {
        const c = currentTrack() || tr[0], lang = c && c.lang ? String(c.lang).toUpperCase() : '';
        return tr.length > 1 ? (lang ? lang + ' ' : '') + (tr.indexOf(c) + 1) + '/' + tr.length : lang || app.t('audio.button');
    }
    /** An error or the stall notice: a short row of named buttons, so «Повторить» and «Сообщить разработчику»
     *  never leave the layer (RU/EN, movie/series, every mode: player_trouble.test.js). */
    function troubleRow(ctx, W) {
        const t = ctx.theme;
        const row = ui.Row({ key: 'pl:ctl', gap: t.space(2), align: 'center', justify: 'center' });
        const b = (key, label, onPress, variant, extra) => row.add(kit.button(ctx, Object.assign({ key: key, label: label, variant: variant || 'secondary', onPress: onPress }, extra || {})));
        // optional controls: only while the row has room for them
        const width = n => Math.ceil(ctx.text.measure(n.props.label, t.type.bodyStrong)) + 2 * t.space(4) + t.space(2);
        const add = (key, label, fn) => {
            const used = row.children.reduce((sum, n) => sum + width(n), 0);
            if (used + width({ props: { label: label } }) <= W - 4 * t.space(4) - (pictureAllowed() ? 0 : t.space(13))) b(key, label, fn);
        };
        b('pl:retry', app.t('common.retry'), retry, 'primary', { disabled: !!m.reopening, autofocus: true });
        // ADR-0028 + the error rule: the error state is persistent UI; «Сообщить разработчику» for an UNKNOWN
        // error only (a known one is named in the status line), and only while parked (kit.canReport)
        if (m.error && !m.reopening && !kit.errorInfo(app, m.error).known && kit.canReport(app)) b('pl:report', app.t('report.button'), () => app.openReport(reportArgs()));
        if (!m.error) b('pl:toggle', app.t(m.wantPlay ? 'player.pause' : 'player.play'), toggle);
        // another track or episode may be the way out
        if (tracks().length && !m.reopening) add('pl:audio', app.t('player.audio', { name: audioLabel(tracks()) }), () => openList());
        if (nextItem()) add('pl:next', app.t('player.next'), () => playNext());
        return row;
    }
    function actions() {
        const subs = (m.info && m.info.subs) || [];
        return {
            playing: m.wantPlay, toggle: toggle, seek: seeker.by, line: m.durationMs > 0 ? { drag: seeker.onDrag, press: seeker.enter } : null, seekSmall: seekSmall(), seekBig: seekBig(),
            audio: m.info ? { label: audioLabel(tracks()), press: () => openList() } : null,
            subs: subs.length ? { label: app.t(m.subsOn ? 'common.on' : 'common.off'), press: () => { m.subsOn = !m.subsOn; rebuild(); } } : null,
            next: nextItem() ? () => playNext() : null
        };
    }

    scr.build = function (ctx) {
        seeker.sync();
        m.stallShown = stalled();                // tick() rebuilds when it changes: the card never comes without its buttons
        const t = ctx.theme, v = ctx.view, W = v.safe.w, d = decision(), picture = d.video === true, hidden = osd.sync();
        const st = ui.Stack({ key: 'pl', grow: 1, background: '#000000' });
        st.add(ui.Video({ key: 'pl:video', fill: true, videoId: app.VIDEO_ID, active: picture && !!m.videoPath }));
        if (!picture) {
            // podcast view: no picture while moving (audio only / not armed / paused)
            const pc = ui.Row({ key: 'pl:podcast', fill: true, padding: [t.space(14), playerOsd.EDGE, t.space(27), playerOsd.EDGE], gap: t.space(5), align: 'center', background: t.colors.bg });
            const ph = Math.min(360, v.safe.h - t.space(43)), pw = Math.round(ph * 2 / 3);
            pc.add(ui.Image({ key: 'pl:poster', width: pw, height: ph, radius: t.radius.md, picture: app.pics.key(args.posterPath, 'w342', pw, ph, 'cover') || null }));
            pc.add(ui.Column({ key: 'pl:podcast:text', gap: t.space(1) }).add(
                ui.Text({ key: 'pl:podcast:kind', text: app.t('player.podcast'), style: t.type.secondaryStrong, color: t.colors.accentHi, visible: d.audio !== 'pause' }),
                ui.Text({ key: 'pl:podcast:title', text: (args.title || '') + (args.item && args.item.episode !== undefined ? ' · S' + args.item.season + 'E' + args.item.episode : ''), style: t.type.hero, color: t.colors.text, width: W - pw - t.space(20) }),
                // the same waiting / stall / sound line as the picture's status (the top bar shows the driving reason)
                ui.Text({ key: 'pl:podcast:status', text: podcastText() || ' ', style: t.type.secondary, color: t.colors.warning, visible: !!podcastText(), width: W - pw - t.space(20) })));
            st.add(pc);
        }
        const bad = trouble(), error = !!m.error && !m.reopening;
        scr.initialFocus = bad ? 'pl:retry' : 'pl:toggle';
        st.add(playerOsd.build(ctx, W, {
            hidden: hidden, picture: picture, model: m, back: () => app.host.back('button'),
            title: args.title || '', episode: args.item && args.item.episode !== undefined ? 'S' + args.item.season + 'E' + args.item.episode : '',
            status: { text: statusText(), color: error ? t.colors.danger : t.colors.warning, error: error, quiet: statusQuiet() },
            row: bad ? troubleRow(ctx, W) : null, actions: actions(),
            // an unknown sound failure: the film plays on with its controls; the report sits beside the sound line
            report: !bad && soundReport() ? { label: app.t('report.button'), press: () => app.openReport(soundReportArgs()) } : null,
            list: m.list ? { tracks: tracks(), current: currentTrack(), message: m.error && !m.reopening && m.error.code !== 'unsupported_audio_codec' ? statusText() : m.list.message || (bad ? statusText() : ''), pick: pickTrack, find: args.item ? findOther : null, findLocked: app.drive.restricted(), close: closeList } : null
        }));
        const root = kit.frame(ctx, null, st);
        root.walk(n => {
            if (n.key === 'banner' && picture) n.props.visible = false;                // the TMDB / Core banner never covers or moves the film
            if (n.key === 'toast-layer') n.props.padding = [0, 0, t.space(bad && picture ? 14 : 27), 0];     // above the controls; under the error card
        });
        return app.full.wrap(ctx, scr, root, picture && !!m.videoPath);
    };
    return scr;
}

module.exports = { playerScreen: playerScreen, SAVE_EVERY_MS: SAVE_EVERY_MS, STALL_MS: STALL_MS, PCM_OFFSET_MS: PCM_OFFSET_MS };
