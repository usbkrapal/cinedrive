// SPDX-License-Identifier: MIT
'use strict';
// The emulated MediaPlayer reads the length of an ADTS file with an ID3v2 tag in front (player.carInfo, the car's media
// display) as that of the same file without it. Whether BMW's MediaPlayer does is a car check (docs/PLAYER.md §4.3).
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { adtsMs } = require('../emu_media_player');
const { buildId3 } = require('../../core/car_media_tag');

/** n ADTS frames, AAC-LC 48 kHz stereo, payload 100 bytes each */
function adts(n) {
    const out = [];
    for (let i = 0; i < n; i++) {
        const len = 107, h = Buffer.from([0xff, 0xf1, 0x4c, 0x80 | (len >> 11), (len >> 3) & 0xff, ((len & 7) << 5) | 0x1f, 0xfc]);
        out.push(h, Buffer.alloc(100, i & 0xff));
    }
    return Buffer.concat(out);
}

describe('emulated MediaPlayer: a tag in front of the sound', () => {
    it('the length is the sound\'s, with or without the tag', () => {
        const sound = adts(235);                                         // 235 x 1024 / 48000 = 5013 ms
        const tag = buildId3({ title: 'FIXTURE Фильм', jpeg: Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(30000, 0x46), Buffer.from([0xff, 0xd9])]) });
        assert.ok(Math.abs(adtsMs(sound) - 5013.3) < 1);
        assert.strictEqual(adtsMs(Buffer.concat([tag, sound])), adtsMs(sound));
        assert.strictEqual(adtsMs(Buffer.concat([tag, sound.slice(0, sound.length - 3)])), adtsMs(sound.slice(0, sound.length - 3)), 'a cut frame at the end');
        assert.strictEqual(adtsMs(tag), 0, 'a tag alone is no sound');
    });
});
