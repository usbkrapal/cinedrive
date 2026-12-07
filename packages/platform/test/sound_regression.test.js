// SPDX-License-Identifier: MIT
'use strict';
// The first playback on the car (0.1.3): the time went 0:02 -> 0:03 -> 0:02 for ever, the picture stood still.
// The emulated MediaPlayer keeps the length it saw at playFile; the FAKE film player here still believes every
// clock tick, as the 0.1.3 player did, so this test holds the UI side alone to «the picture never goes back».
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { createMguMediaAudio } = require('../media_audio_mgu');
const { bindAudioToPlayer } = require('../media_audio_bridge');
const { createEmuMediaPlayer } = require('../emu_media_player');
const { createFakeFilmPlayer } = require('./fake_film_player');
const { fakeClock, flushAll } = require('./fake_platform');

describe('sound regression', () => {
    it('picture never goes back on a MediaPlayer that keeps the opened length', async () => {
        const clock = fakeClock();
        const player = createFakeFilmPlayer(clock, { legacy: true, naiveClock: true });
        const sig = createEmuMediaPlayer(Object.assign({ lengthOf: player.lengthOf }, clock));
        const audio = createMguMediaAudio(Object.assign({ signals: sig, monoMs: clock.now }, clock));
        const b = bindAudioToPlayer(audio, player, {});
        player.start(0);
        let top = 0, back = 0, heard = 0;
        const shown = [];
        for (let i = 1; i <= 600; i++) {               // 30 s of 50 ms steps
            clock.advance(50);
            await flushAll(3);
            const pos = player.pos();
            back = Math.max(back, top - pos); top = Math.max(top, pos);
            if (sig.heard()) heard += 50;
            if (i % 12 === 0 && shown.length < 16) shown.push((pos / 1000).toFixed(1));
        }
        b.unbind();
        assert.ok(back <= 300 && top > 28000 && heard > 27000, 'after 30 s: furthest position ' + top + ' ms, went back by up to ' + Math.round(back) + ' ms, sound heard ' + heard + ' ms, time shown every 0.6 s: ' + shown.join(' '));
    });
});
