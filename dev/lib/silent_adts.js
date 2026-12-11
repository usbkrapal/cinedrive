// SPDX-License-Identifier: MIT
'use strict';
// FAKE player only: one silent AAC-LC frame (48 kHz, stereo) in ADTS, written bit by bit from the AAC syntax by us:
// a channel_pair_element whose two channel streams have max_sfb 0 (no spectral data: digital silence), then END.
// 14 bytes, 1024 samples. dev/fake_player.js builds its car card from it (docs/PLAYER_CLIENT.md §2.0 carCard); the
// real player makes its frame with its own encoder (cd_at_silent_adts). No bytes of any other project.

function bits() {
    const out = [];
    let cur = 0, n = 0;
    return {
        put(v, w) { for (let i = w - 1; i >= 0; i--) { cur = (cur << 1) | ((v >> i) & 1); if (++n === 8) { out.push(cur); cur = 0; n = 0; } } },
        bytes() { if (n) out.push(cur << (8 - n)); return Buffer.from(out); }
    };
}

/** raw_data_block: CPE (tag 0, no common window), two empty individual channel streams, END; byte aligned. */
function silentRaw() {
    const b = bits();
    b.put(1, 3); b.put(0, 4); b.put(0, 1);                    // ID_CPE, element_instance_tag, common_window
    for (let ch = 0; ch < 2; ch++) {
        b.put(100, 8);                                        // global_gain (any: nothing is scaled)
        b.put(0, 1); b.put(0, 2); b.put(0, 1); b.put(0, 6); b.put(0, 1);    // ics_info: reserved, ONLY_LONG, shape, max_sfb 0, no predictor
        b.put(0, 1); b.put(0, 1); b.put(0, 1);                // no pulse, tns, gain control
    }
    b.put(7, 3);                                              // ID_END
    return b.bytes();
}

/** One ADTS frame: MPEG-4, no CRC, AAC LC, 48000 Hz (index 3), 2 channels, buffer fullness 0x7FF (VBR). */
function silentAdtsFrame() {
    const raw = silentRaw(), len = 7 + raw.length, b = bits();
    b.put(0xfff, 12); b.put(0, 1); b.put(0, 2); b.put(1, 1);  // syncword, MPEG-4, layer, protection_absent
    b.put(1, 2); b.put(3, 4); b.put(0, 1); b.put(2, 3);       // profile LC, 48 kHz, private, channel configuration 2
    b.put(0, 4);                                              // original, home, copyright bits
    b.put(len, 13); b.put(0x7ff, 11); b.put(0, 2);            // frame_length, buffer fullness, one raw data block
    return Buffer.concat([b.bytes(), raw]);
}

module.exports = { silentAdtsFrame: silentAdtsFrame, FRAME_SAMPLES: 1024, RATE: 48000 };
