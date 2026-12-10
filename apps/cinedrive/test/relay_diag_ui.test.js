// SPDX-License-Identifier: MIT
'use strict';
// ADR-0034: the Diagnostics screen's https line from diag.status.relay (both languages).
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const strings = require('../cd_strings');
const diag = require('../screen_diag');

const RELAY = { mode: 'child', restarts: 1, relays: 1, rssMB: 31, tls12: false,
    last: { result: 'ok', status: 206, bytes: 1000, ms: 9000, maxGapMs: 3100, kbps: 2100, tls: 'TLSv1.3', cipher: 'TLS_AES_128_GCM_SHA256', resumed: true, agoS: 2 },
    loop: { count: 3, maxMs: 1800, lastMs: 900, lastAgoS: 4 }, relayLoop: { count: 0, maxMs: 0 }, slowSaves: { count: 2, maxMs: 1700 } };

describe('Diagnostics: the https relay line (ADR-0034)', () => {
    it('Russian and English: process, restarts, TLS, rate, gap, stalls, slow saves', () => {
        const ru = { t: strings.translator('ru') }, en = { t: strings.translator('en') };
        assert.strictEqual(diag.relayText(ru, RELAY), 'отдельный процесс · перезапусков 1 · 31 MB · TLSv1.3 TLS_AES_128_GCM_SHA256, 2100 кбит/с, пауза до 3.1 с · сессия TLS возобновлена · задержки цикла: служба 3 (до 1.8 с), поток 0; медленных сохранений 2');
        assert.strictEqual(diag.relayText(en, Object.assign({}, RELAY, { mode: 'core', restarts: 0, rssMB: undefined, tls12: true, last: undefined })), 'inside the service · TLS 1.2 · loop stalls: service 3 (up to 1.8 s), stream 0; slow saves 2');
        assert.strictEqual(diag.relayText(ru, undefined), null);
    });
});
