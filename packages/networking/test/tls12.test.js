// SPDX-License-Identifier: MIT
'use strict';
// ADR-0034: secureProtocol 'TLSv1_2_method' pins an https stream to TLS 1.2 (setting torrserver.tls12),
// in http.stream(), in the relay and in the relay process. FAKE https server with a throwaway
// certificate; no real server, no car.
const assert = require('assert'), http = require('http'), https = require('https');
const { describe, it, before, after } = require('../../../test/run');
const { makeFakeCert } = require('./fake_tls');
const H = require('../http');
const { createLogger, createMemorySink } = require('../../log/log');
const { createRelayHost } = require('../../core/relay_host');

const BODY = Buffer.alloc(200000, 9);

describe('ADR-0034: TLS 1.2 only, on request', () => {
    const cert = makeFakeCert();
    let server, origin;
    before(() => new Promise(resolve => {
        if (!cert) { resolve(); return; }
        server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => { res.writeHead(200, { 'content-length': String(BODY.length) }); res.end(BODY); });
        server.listen(0, '127.0.0.1', () => { origin = 'https://127.0.0.1:' + server.address().port; resolve(); });
    }));
    after(() => { if (server) server.close(); H.destroyAgents(); });

    it('http.stream: secureProtocol TLSv1_2_method negotiates TLS 1.2; other values are refused', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const r = await H.stream({ url: origin + '/x', ca: cert.cert, secureProtocol: 'TLSv1_2_method', agent: new https.Agent({ keepAlive: false }) });
        r.body.resume();
        assert.strictEqual(r.tls.protocol, 'TLSv1.2');
        await new Promise(res => r.body.on('end', res));
        const code = await H.stream({ url: origin + '/x', ca: cert.cert, secureProtocol: 'SSLv3_method' }).then(() => 'resolved', e => e.code);
        assert.strictEqual(code, 'EHTTP');
    });
    it('the relay process honours tls12 per token', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const sink = createMemorySink();
        const relay = createRelayHost({ log: createLogger({ sink: sink }), ca: cert.cert, env: {} });
        try {
            const r = await relay.register({ url: origin + '/film', headers: {}, tls12: true });
            await new Promise((resolve, reject) => http.get(Object.assign(require('url').parse(r.url), { agent: false }), res => { res.resume(); res.on('end', resolve); }).on('error', reject));
            for (let i = 0; i < 100 && !sink.records().some(x => x.msg === 'stream proxy relay'); i++) await new Promise(res => setTimeout(res, 20));
            assert.strictEqual(sink.records().filter(x => x.msg === 'stream proxy relay').pop().tls, 'TLSv1.2');
            assert.strictEqual(relay.stats().last.tls, 'TLSv1.2');
        } finally { await relay.close(); }
    });
});
