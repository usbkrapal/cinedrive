// SPDX-License-Identifier: MIT
'use strict';
// The player screen and the film's sound (0.1.7 PCM): the notice line for each reason of player_schemas.PCM_FAILURES,
// the report button for an unknown one, the facts kept for a report, the open with audioRoute 'pcm', the audio track
// number sent to the player. The real PCM bridge and route on the EMULATED AudioManager; FAKE Core, FAKE player client.
// Desk only.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const SM = require('../settings_model');
const { createEmuPcmRoute } = require('../../../packages/platform/pcm_route_emu');

const DEVICE = { media_sink: 'smartx:FAKE-media-sink', carlife: 'plug:smartx:FAKE-carlife' };
/**
 * FAKE player client speaking the frozen PCM contract. o.fail: {media_sink: {reason, err?}, carlife: ...}; o.noPcm: a
 * 0.1.6 player; o.helloPcm: hello.pcm.
 */
function fakeClient(o) {
    o = o || {};
    const c = new EventEmitter();
    c.opens = []; c.cmds = []; c.outs = [];
    c.hello = { proto: 1, caps: ['sw', 'sessions', 'audio_cut'].concat(o.noPcm || o.helloPcm ? [] : ['pcm_out', 'car_card']) };
    if (!o.noPcm) c.hello.pcm = o.helloPcm || { ok: true, reason: null, routes: ['media_sink', 'carlife'], smartxGid: 2023 };
    c.s = { state: 'Idle' };
    ['video', 'stop', 'pause', 'play', 'seek', 'rebuffer'].forEach(n => { c[n] = () => { c.cmds.push(n); return Promise.resolve({}); }; });
    c.open = a => { c.opens.push(a); return Promise.resolve({}); };
    c.offset = () => Promise.resolve({});
    c.status = () => Promise.resolve({ route: 'pcm', pcm: null });
    c.carCard = () => Promise.reject(Object.assign(new Error('FAKE'), { code: 'bad_state' }));
    const later = fn => setImmediate(fn);
    c.audioOut = (on, route) => {
        c.outs.push(on ? 'on:' + route : 'off');
        if (!on) { later(() => c.emit('audioOut', { state: 'off', route: route })); return Promise.resolve({ state: 'off', writtenMs: 0, xruns: 0 }); }
        const f = (o.fail || {})[route];
        later(() => {
            if (f) c.emit('audioOut', Object.assign({ state: 'failed', route: route, device: DEVICE[route] }, f));
            else { c.emit('audioOut', { state: 'ready', route: route, device: DEVICE[route] }); c.emit('audioOut', { state: 'playing', route: route, device: DEVICE[route] }); }
        });
        return Promise.resolve({ state: 'opening' });
    };
    return c;
}
async function openPlayer(h, o) {
    o = o || {};
    const c = fakeClient(o);
    const route = createEmuPcmRoute(Object.assign({ monoMs: h.clk.now, now: h.clk.now, emu: { lengthOf: () => 3600000, idleRouteMs: 0 }, failConnect: o.failConnect }, h.clk.timers));
    h.app.platform.createPcmRoute = () => route;
    h.app.player.ensure = () => Promise.resolve(c);
    h.app.open('player', { session: 'b'.repeat(32), startMs: 0, title: 'FIXTURE', sourceId: 'FIXTURE', item: { tmdbType: 'movie', tmdbId: 900002 } });
    await h.settle();
    return { c: c, p: h.top(), route: route };
}
/** the clock in 50 ms steps, with the emulated car's ticks */
async function run(h, ms) { for (let i = 0; i < ms; i += 50) { h.clk.advance(50); for (let k = 0; k < 4; k++) await new Promise(r => setImmediate(r)); } await h.settle(1); }
async function playing(h, t) { t.c.emit('state', { state: 'Resolving' }); t.c.emit('state', { state: 'Buffering' }); t.c.emit('state', { state: 'Playing' }); await run(h, 3000); }
const text = (h, key) => { const n = h.find(key); return n && n.props.visible !== false ? String(n.props.text).trim() : ''; };
const BOTH = (reason, err) => ({ media_sink: { reason: reason, err: err }, carlife: { reason: reason, err: err } });

describe('player screen: why there is no sound, one line, the film goes on', () => {
    const CASES = [
        ['no libasound', { fail: { media_sink: { reason: 'alsa_load' } } }, 'Нет звука: в системе нет звуковой библиотеки', 'No sound: the system has no sound library'],
        ['no access to the lock', { fail: BOTH('smartx_lock') }, 'Нет звука: нет доступа к звуковому выходу', 'No sound: no access to the sound output'],
        ['both devices busy', { fail: BOTH('device_open', -16) }, 'Нет звука: звуковой выход занят', 'No sound: the sound output is busy'],
        ['no device', { fail: BOTH('device_open', -2) }, 'Нет звука: звуковой выход не найден', 'No sound: the sound output was not found'],
        ['bad params', { fail: BOTH('params') }, 'Нет звука: звуковой выход не найден', 'No sound: the sound output was not found'],
        ['a stuck device', { fail: { media_sink: { reason: 'open_timeout' } } }, 'Нет звука: вывод завис, перезапустите фильм', 'No sound: the output hung, start the film again'],
        ['the car refuses both routes', { failConnect: { media_sink: 'audio_connect_refused', carlife: 'audio_no_source' } }, 'Нет звука: автомобиль не дал звуковой канал', 'No sound: the car refused the sound channel'],
        ['a 0.1.6 player', { noPcm: true }, 'Нет звука: обновите сервис CINEDRIVE до 0.1.7', 'No sound: update the CINEDRIVE service to 0.1.7'],
        ['libasound missing at the player\'s start', { helloPcm: { ok: false, reason: 'alsa_load' } }, 'Нет звука: в системе нет звуковой библиотеки', 'No sound: the system has no sound library']
    ];
    CASES.forEach(x => ['ru', 'en'].forEach(lang => it(x[0] + ' (' + lang + ')', async () => {
        const h = await startHarness({});
        try {
            await SM.save(h.app, { 'ui.language': lang }); await h.settle();
            const t = await openPlayer(h, x[1]);
            await playing(h, t);
            assert.strictEqual(text(h, 'pl:status'), lang === 'ru' ? x[2] : x[3]);
            assert.ok(h.find('pl:rew'), 'the normal controls stay');
            assert.ok(!h.find('pl:soundReport'), 'a known reason: no report button');
            assert.strictEqual(t.p.model.error, null);
            assert.ok(t.c.cmds.indexOf('pause') < 0, 'the film goes on');
            assert.deepStrictEqual(t.route.emu.mineNow(), [], 'no route is kept');
            if (x[1].noPcm || x[1].helloPcm) assert.deepStrictEqual(t.c.outs, [], 'nothing asked of a player without PCM');
            assert.strictEqual(t.c.opens[0].audioRoute, x[1].noPcm || x[1].helloPcm ? undefined : 'pcm');
        } finally { await h.stop(); }
    })));
    it('the waiting text, the driving text and an error come first; the podcast view shows the sound line', async () => {
        const h = await startHarness({});
        try {
            await SM.save(h.app, { 'playback.drivingMode': 'audioOnly' }); await h.settle();
            const NO = 'Нет звука: звуковой выход не найден';
            const t = await openPlayer(h, { fail: BOTH('device_open', -2) });
            await playing(h, t);
            assert.strictEqual(text(h, 'pl:status'), NO);
            t.c.emit('state', { state: 'Buffering' }); await h.settle();
            assert.ok(text(h, 'pl:status') !== NO, 'waiting text first');
            t.c.emit('state', { state: 'Playing' }); await h.settle();
            h.gate.set(false); await h.settle();
            assert.ok(text(h, 'pl:status') !== NO, 'the driving text stays on top');
            assert.strictEqual(text(h, 'pl:podcast:status'), NO);
            t.c.emit('playerError', { code: 'network' }); await h.settle();
            assert.ok(text(h, 'pl:status') !== NO && text(h, 'pl:podcast:status') !== NO);
        } finally { await h.stop(); }
    });
    it('a write failure: «Восстанавливаем звук…» until the device plays again', async () => {
        const h = await startHarness({});
        try {
            const t = await openPlayer(h);
            await playing(h, t);
            assert.strictEqual(text(h, 'pl:status'), '');
            await run(h, 6000);
            t.c.emit('audioOut', { state: 'failed', route: 'media_sink', reason: 'alsa_write', err: -5 }); await run(h, 100);
            assert.strictEqual(text(h, 'pl:status'), 'Восстанавливаем звук…');
            t.c.emit('audioOut', { state: 'playing', route: 'media_sink' }); await run(h, 100);
            assert.strictEqual(text(h, 'pl:status'), '');
        } finally { await h.stop(); }
    });
    it('the device stalls: paused with «Звук прерван — запустите видео снова»', async () => {
        const h = await startHarness({});
        try {
            const t = await openPlayer(h);
            await playing(h, t);
            t.c.emit('audioOut', { state: 'lost', route: 'media_sink', reason: 'stalled' }); await run(h, 200);
            assert.ok(t.c.cmds.indexOf('pause') >= 0);
            assert.strictEqual(t.p.model.routePaused, true);
            assert.strictEqual(h.host._toast && h.host._toast.text, 'Звук прерван — запустите видео снова');
        } finally { await h.stop(); }
    });
});

describe('player screen: an unknown sound failure offers the report, only while parked', () => {
    it('«Нет звука: ошибка weird», «Сообщить разработчику» opens the report with player.sound:weird; moving: no button', async () => {
        const h = await startHarness({});
        try {
            const t = await openPlayer(h, { fail: BOTH('weird_reason', -71) });
            await playing(h, t);
            assert.strictEqual(text(h, 'pl:status'), 'Нет звука: ошибка weird_reason');
            assert.ok(h.find('pl:soundReport'), 'the report button');
            assert.ok(!h.find('pl:retry'), 'no «Повторить» for the sound');
            assert.ok(h.find('pl:toggle'), 'the film can still be paused');
            let asked = null;
            h.app.openReport = a => { asked = a; };
            h.press('pl:soundReport');
            assert.strictEqual(asked.error.code, 'player.sound:weird_reason');
            assert.strictEqual(asked.error.message, 'Нет звука: ошибка weird_reason');
            assert.strictEqual(asked.error.detail, 'err -71');
            h.gate.set(false); await h.settle();
            assert.ok(!h.find('pl:soundReport'), 'not while moving');
            assert.strictEqual(t.p.model.error, null);
        } finally { await h.stop(); }
    });
});

describe('player screen: an unknown sound failure keeps the normal controls', () => {
    it('no card: pl:seek, the progress line, ±10 and the subtitles work while pl:soundReport is shown; the report opens', async () => {
        const h = await startHarness({});
        try {
            const t = await openPlayer(h, { fail: BOTH('weird_reason', -71) });
            t.c.emit('info', { durationMs: 3600000, audio: [{ index: 1, lang: 'rus', codec: 'aac' }], subs: [{ index: 2, lang: 'rus' }] });
            await playing(h, t);
            h.host.refresh(t.p); await h.settle();
            assert.strictEqual(text(h, 'pl:status'), 'Нет звука: ошибка weird_reason');
            assert.ok(h.find('pl:soundReport'), 'the report button beside the line');
            assert.ok(!h.find('pl:retry') && !h.find('pl:statusIcon') && !h.find('pl:lowRow'), 'no trouble card, no «Повторить»');
            assert.strictEqual(h.find('pl:statusBox').props.background, require('../player_osd').BOX, 'the plain message box, not the card');
            ['pl:rew2', 'pl:rew', 'pl:toggle', 'pl:fwd', 'pl:fwd2', 'pl:subs', 'pl:audio', 'pl:prog'].forEach(k => assert.ok(h.find(k), k));
            const seek = h.find('pl:seek');
            assert.ok(seek && typeof seek.props.onDrag === 'function' && typeof seek.props.onPress === 'function', 'the progress line takes input');
            h.press('pl:fwd'); await run(h, 1000);
            assert.ok(t.c.cmds.indexOf('seek') >= 0, '+10 seeks: ' + t.c.cmds.join(','));
            assert.strictEqual(t.p.model.subsOn, false);
            h.press('pl:subs'); await h.settle();
            assert.strictEqual(t.p.model.subsOn, true, 'the subtitles button works');
            assert.ok(h.find('pl:soundReport') && h.find('pl:seek'), 'both stay after the rebuild');
            let asked = null;
            h.app.openReport = a => { asked = a; };
            h.press('pl:soundReport');
            assert.strictEqual(asked && asked.error.code, 'player.sound:weird_reason');
            assert.strictEqual(t.p.model.error, null);
        } finally { await h.stop(); }
    });
});

describe('player screen: the sound route and the report', () => {
    it('media_sink is used and remembered; leaving the player releases the route; the pcm line is kept for a report', async () => {
        const h = await startHarness({});
        try {
            const t = await openPlayer(h);
            await playing(h, t);
            assert.deepStrictEqual(t.c.outs, ['on:media_sink']);
            assert.deepStrictEqual(t.route.emu.mineNow().map(c => c.sourceID), [901]);
            assert.strictEqual(h.app.pcmDevice, 'media_sink');
            assert.strictEqual(t.c.opens[0].audioRoute, 'pcm');
            h.host.back('test'); await run(h, 2000);
            assert.deepStrictEqual(t.route.emu.mineNow(), [], 'leaving the player releases the route');
            assert.strictEqual(t.c.outs[t.c.outs.length - 1], 'off');
            const l = h.app.soundStats.summaryLines();
            assert.ok(/^pcm: dev=media_sink state=\S+ tries=media_sink:ok /.test(l[0]), l.join('\n'));
            assert.ok(l.indexOf('carlife spoof=off') >= 0);
        } finally { await h.stop(); }
    });
    it('media_sink fails: carlife is used and comes first for the next film of this UI process', async () => {
        const h = await startHarness({});
        try {
            const t = await openPlayer(h, { fail: { media_sink: { reason: 'device_open', err: -2 } } });
            await playing(h, t);
            assert.deepStrictEqual(t.c.outs, ['on:media_sink', 'off', 'on:carlife']);
            assert.strictEqual(text(h, 'pl:status'), '');
            h.host.back('test'); await run(h, 2000);
            const t2 = await openPlayer(h);
            await playing(h, t2);
            assert.deepStrictEqual(t2.c.outs, ['on:carlife']);
        } finally { await h.stop(); }
    });
});

describe('player screen: audio track number', () => {
    it('labels use the container index, open gets the place in info.audio; a retry keeps the choice', async () => {
        const h = await startHarness({});
        try {
            const t = await openPlayer(h), call = h.app.call;
            h.app.call = (name, a, o) => (name === 'playback.prepare' ? Promise.resolve({ status: 'ready', session: 'c'.repeat(32), startMs: 0 }) : call(name, a, o));
            // FIXTURE: stream 0 is the video, 1 and 2 are the sound
            t.c.emit('state', { state: 'Playing' });
            t.c.emit('info', { audio: [{ index: 1, lang: 'rus', codec: 'aac', selected: true }, { index: 2, lang: 'eng', codec: 'aac' }] }); await h.settle();
            assert.strictEqual(t.c.opens[0].audioTrack, undefined);
            h.press('pl:audio'); h.press('pl:track1'); await h.settle();
            assert.strictEqual(t.c.opens[1].audioTrack, 1);
            assert.ok(/ENG 2\/2/.test(h.find('pl:audio:label').props.text));
            t.p.reopen(null); await h.settle();
            assert.strictEqual(t.c.opens[2].audioTrack, 1);
            h.press('pl:audio'); h.press('pl:track0'); await h.settle();
            assert.strictEqual(t.c.opens[3].audioTrack, 0);
        } finally { await h.stop(); }
    });
});
