// SPDX-License-Identifier: MIT
'use strict';
// The player screen and the car's sound: the notice line, the facts kept for a report, the audio track number
// sent to the player. FAKE Core, FAKE player client, FAKE car audio; desk only.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const SM = require('../settings_model');

async function openPlayer(h, audio) {
    const c = new EventEmitter();
    c.opens = []; c.cmds = [];
    ['video', 'stop', 'pause', 'play', 'seek', 'rebuffer'].forEach(n => { c[n] = () => { c.cmds.push(n); return Promise.resolve({}); }; });
    c.open = a => { c.opens.push(a); return Promise.resolve({}); };
    if (audio) h.app.platform.createMediaAudio = () => audio;
    h.app.player.ensure = () => Promise.resolve(c);
    h.app.open('player', { session: 'b'.repeat(32), startMs: 0, title: 'FIXTURE', sourceId: 'FIXTURE', item: { tmdbType: 'movie', tmdbId: 900002 } });
    await h.settle();
    return { c: c, p: h.top() };
}
/** FAKE car audio: every connect is refused. */
function deadAudio(h) {
    const a = new EventEmitter();
    a.released = 0;
    a.t = h.clk.timers; a.monoMs = h.clk.now;
    a.snapshot = () => ({ state: 'error', stats: {} });
    a.reconnect = () => Promise.reject(Object.assign(new Error('FAKE'), { code: 'audio_connect_refused' }));
    a.quiet = () => Promise.resolve({});
    a.release = () => { a.released++; return Promise.resolve({}); };
    return a;
}
const text = (h, key) => { const n = h.find(key); return n && n.props.visible !== false ? String(n.props.text).trim() : ''; };

describe('player screen: sound trouble is one line, the film goes on', () => {
    [['ru', 'Восстанавливаем звук…', 'Без звука: плеер автомобиля не отвечает'], ['en', 'Restoring sound…', 'No sound: the car player does not respond']].forEach(x => it(x[0], async () => {
        const h = await startHarness({});
        try {
            await SM.save(h.app, { 'ui.language': x[0], 'playback.drivingMode': 'audioOnly' }); await h.settle();
            const audio = deadAudio(h), t = await openPlayer(h, audio);
            t.c.emit('state', { state: 'Resolving' }); t.c.emit('state', { state: 'Playing' }); await h.settle();
            assert.strictEqual(text(h, 'pl:status'), x[1]);
            assert.ok(h.find('pl:rew'), 'the normal controls stay');
            t.c.emit('state', { state: 'Buffering' }); await h.settle();
            assert.ok(text(h, 'pl:status') !== x[1], 'waiting text first');
            t.c.emit('state', { state: 'Playing' }); await h.settle();
            for (let i = 0; i < 16; i++) { h.clk.advance(1000); await h.settle(); }
            assert.strictEqual(text(h, 'pl:status'), x[2]);
            assert.strictEqual(t.p.model.error, null);
            assert.ok(t.c.cmds.indexOf('pause') < 0);
            h.gate.set(false); await h.settle();
            assert.ok(text(h, 'pl:status') !== x[2], 'the driving text stays on top');
            assert.strictEqual(text(h, 'pl:podcast:status'), x[2]);
            t.c.emit('playerError', { code: 'network' }); await h.settle();
            assert.ok(text(h, 'pl:status') !== x[2] && text(h, 'pl:podcast:status') !== x[2]);
            const n = audio.released;
            h.host.back('test'); await h.settle();
            assert.ok(audio.released > n, 'leaving the player releases the route');
            const l = h.app.soundStats.summaryLines();
            assert.ok(/^sound: .* recov=3 /.test(l[l.length - 1]), 'kept for a report: ' + l);
        } finally { await h.stop(); }
    }));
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
