// SPDX-License-Identifier: MIT
'use strict';
// DESK TEST ONLY (tests/e2e/real_chain/README.md): a transparent timing proxy between Core and the player's
// player-ctl.sock. Core connects to `listenPath` (CINEDRIVE_PLAYER_CTL_SOCK); every byte goes on to the
// player's `upstreamPath` unchanged. The proxy only reads the JSON lines to time them: for each `session.open`
// it records when Core sent it and when the player's reply came back (and its ok/err code). It never records
// or prints a line's contents (they carry the stream URL and the TorrServer credentials): only the URL's scheme,
// whether it is Core's loopback relay, and whether credentials came along. `lastUrl` stays in memory.
//
// Test knobs (all off by default):
//   delayOpenReplyMs  hold the player's reply to session.open this long (simulates a slow player)
//   dropClient()      closes Core's connection (Core's ctl state goes down; the next connect is fresh)
//   ping()            sends a `status` with a private id up the same connection and times the reply
//                     (the reply is swallowed): the player's control-loop latency while it plays
const net = require('net'), fs = require('fs');

const PING_ID0 = 4000000000;        // above anything Core uses in practice (u32 ids, counting from 1)

function startCtlProxy(listenPath, upstreamPath) {
    const st = {
        opens: [], pings: [], connections: 0, delayOpenReplyMs: 0, client: null, upstream: null, nextPing: PING_ID0, events: []
    };
    const pendingOpen = new Map();   // id -> record
    const pendingPing = new Map();
    const server = net.createServer(client => {
        st.connections++;
        const conn = { n: st.connections, t: Date.now() };
        st.events.push({ t: Date.now(), ev: 'core-connect', n: conn.n });
        const up = net.connect(upstreamPath);
        st.client = client; st.upstream = up;
        let inBuf = '', outBuf = '';
        let outChain = Promise.resolve();
        client.on('data', chunk => {
            up.write(chunk);
            inBuf += chunk.toString('utf8');
            let i;
            while ((i = inBuf.indexOf('\n')) >= 0) {
                const line = inBuf.slice(0, i); inBuf = inBuf.slice(i + 1);
                let m = null; try { m = JSON.parse(line); } catch (e) { m = null; }
                if (m && m.cmd === 'session.open') {
                    const r = { conn: conn.n, id: m.id, tReq: Date.now(), tRep: null, ok: null, err: null, scheme: String(m.url || '').split(':')[0].toLowerCase(),
                        loopback: /^http:\/\/127\.0\.0\.1:\d+\/s\//.test(String(m.url || '')), auth: !!m.auth };
                    st.lastUrl = m.url;              // in memory only, for run_real.js's Range check
                    st.opens.push(r); pendingOpen.set(conn.n + ':' + m.id, r);
                }
            }
        });
        up.on('data', chunk => {
            outBuf += chunk.toString('utf8');
            let i;
            while ((i = outBuf.indexOf('\n')) >= 0) {
                const line = outBuf.slice(0, i + 1); outBuf = outBuf.slice(i + 1);
                let m = null; try { m = JSON.parse(line); } catch (e) { m = null; }
                if (m && m.ev === 'reply' && pendingPing.has(m.id)) {
                    const p = pendingPing.get(m.id); pendingPing.delete(m.id);
                    p.tRep = Date.now(); p.ms = p.tRep - p.tReq; p.ok = m.ok === true; p.state = m.data && m.data.state;
                    continue;                       // private: Core never sees it
                }
                const key = conn.n + ':' + (m && m.id);
                const r = m && m.ev === 'reply' ? pendingOpen.get(key) : null;
                if (r) {
                    pendingOpen.delete(key);
                    r.tPlayer = Date.now(); r.ok = m.ok === true; r.err = m.ok === true ? null : String(m.err || '');
                    const delay = st.delayOpenReplyMs;
                    r.injectedDelayMs = delay;
                    outChain = outChain.then(() => new Promise(res => setTimeout(res, delay))).then(() => {
                        r.tRep = Date.now();
                        if (!client.destroyed) client.write(line);
                    });
                } else {
                    outChain = outChain.then(() => { if (!client.destroyed) client.write(line); });
                }
            }
        });
        const close = why => {
            st.events.push({ t: Date.now(), ev: 'closed:' + why, n: conn.n });
            client.destroy(); up.destroy();
            if (st.client === client) { st.client = null; st.upstream = null; }
        };
        client.on('close', () => close('core')); up.on('close', () => close('player'));
        client.on('error', () => close('core-error')); up.on('error', () => close('player-error'));
    });
    try { if (fs.lstatSync(listenPath).isSocket()) fs.unlinkSync(listenPath); } catch (e) { /* none */ }
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPath, () => {
            resolve({
                state: st,
                dropClient() { if (st.client) { st.client.destroy(); return true; } return false; },
                /** Times one `status` on the live upstream connection; resolves {ms} or {error}. */
                ping(timeoutMs) {
                    const up = st.upstream;
                    if (!up || up.destroyed) return Promise.resolve({ error: 'no connection' });
                    const id = st.nextPing++;
                    const p = { id: id, tReq: Date.now(), tRep: null, ms: null };
                    pendingPing.set(id, p); st.pings.push(p);
                    up.write(JSON.stringify({ id: id, cmd: 'status' }) + '\n');
                    return new Promise(res => {
                        const until = Date.now() + (timeoutMs || 10000);
                        const check = () => {
                            if (p.tRep) return res({ ms: p.ms, state: p.state });
                            if (Date.now() > until) { pendingPing.delete(id); return res({ error: 'timeout', ms: Date.now() - p.tReq }); }
                            setTimeout(check, 5);
                        };
                        check();
                    });
                },
                close: () => new Promise(r => { if (st.client) st.client.destroy(); server.close(() => r()); })
            });
        });
    });
}

module.exports = { startCtlProxy: startCtlProxy };
