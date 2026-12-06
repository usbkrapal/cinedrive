// SPDX-License-Identifier: MIT
// CINEDRIVE report relay (ADR-0028, README.md, schema.md): a Cloudflare Worker (ES module).
//   POST /report, Content-Type: application/json, body ≤ 64 KiB, schema v1
//   → one Telegram sendDocument to TELEGRAM_CHAT_ID → 200 {ok: true, id}
// Worker secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID. Durable Object binding: REPORT_GATE (class
// ReportGate: atomic rate limits and de-duplication, src/ratelimit.js).
// Vars: RL_PER_IP_HOUR (5), RL_GLOBAL_DAY (50). No CORS: browsers are not clients of this relay.
// Logs: one line per request with the outcome and the report id only (no IP, no content, no URL).

import { MAX_BODY_BYTES, validateReport, scrubReport } from './validate.js';
import { hashIp, gateCall, ReportGate } from './ratelimit.js';
import { buildCaption, sendDocument } from './telegram.js';

export { ReportGate };

function reply(status, body, extra) {
    const headers = {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
    };
    if (extra) for (const k of Object.keys(extra)) headers[k] = extra[k];
    return new Response(JSON.stringify(body), { status: status, headers: headers });
}
const err = (status, code, more, extra) => {
    const body = { ok: false, error: code };
    if (more) for (const k of Object.keys(more)) body[k] = more[k];
    return reply(status, body, extra);
};

/** Reads at most max bytes; returns null when the body is larger. */
async function readCapped(request, max) {
    if (!request.body) return new Uint8Array(0);
    const reader = request.body.getReader(), chunks = [];
    let total = 0;
    for (;;) {
        const step = await reader.read();
        if (step.done) break;
        total += step.value.byteLength;
        if (total > max) { try { await reader.cancel(); } catch (e) { /* ignore */ } return null; }
        chunks.push(step.value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return out;
}

function log(deps, outcome, id) {
    deps.log(JSON.stringify({ evt: 'report', outcome: outcome, id: id || null }));
}

/**
 * The whole request handling; `deps` makes time, fetch and logging replaceable in tests.
 * @param {Request} request
 * @param {object} env
 * @param {{fetch: Function, now: () => number, log: (s: string) => void}} deps
 */
export async function handle(request, env, deps) {
    const url = new URL(request.url);
    if (url.pathname !== '/report') return err(404, 'not_found');
    if (request.method !== 'POST') return err(405, 'method_not_allowed', null, { allow: 'POST' });
    if (!/^application\/json(\s*;|\s*$)/i.test(request.headers.get('content-type') || '')) return err(415, 'unsupported_media_type');
    const declared = request.headers.get('content-length');
    if (declared !== null && !(Number(declared) <= MAX_BODY_BYTES)) { log(deps, 'too_large'); return err(413, 'too_large', { max: MAX_BODY_BYTES }); }
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID || !env.REPORT_GATE) { log(deps, 'not_configured'); return err(503, 'not_configured'); }

    const bytes = await readCapped(request, MAX_BODY_BYTES);
    if (bytes === null) { log(deps, 'too_large'); return err(413, 'too_large', { max: MAX_BODY_BYTES }); }
    let report;
    try {
        report = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch (e) {
        log(deps, 'bad_json');
        return err(400, 'bad_json');
    }
    const check = validateReport(report);
    if (!check.ok) { log(deps, 'bad_schema'); return err(400, 'bad_schema', { field: check.field, reason: check.reason }); }
    const id = report.reportId, gate = env.REPORT_GATE;

    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const now = deps.now();
    // One atomic step in the Durable Object: duplicate? in flight? limits? then count and mark in flight.
    const rl = await gateCall(gate, 'reserve', { id: id, ipHash: await hashIp(ip, env.TELEGRAM_BOT_TOKEN), now: now });
    if (rl.dup) { log(deps, 'duplicate', id); return reply(200, { ok: true, id: id, duplicate: true }); }
    if (!rl.ok) {
        log(deps, 'rate_limited_' + rl.scope, id);
        return err(429, 'rate_limited', { scope: rl.scope, retryAfter: rl.retryAfter }, { 'retry-after': String(rl.retryAfter) });
    }

    const clean = scrubReport(report);
    const sent = await sendDocument({
        fetch: deps.fetch,
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: env.TELEGRAM_CHAT_ID,
        caption: buildCaption(clean.report, clean.redactions),
        json: JSON.stringify(clean.report, null, 1),
        filename: 'cinedrive-report-' + id + '.json'
    });
    await gateCall(gate, 'finish', { id: id, sent: !!sent.ok, now: deps.now() });
    if (!sent.ok) { log(deps, 'upstream_' + sent.status, id); return err(502, 'upstream'); }
    log(deps, 'sent', id);
    return reply(200, { ok: true, id: id });
}

export default {
    async fetch(request, env) {
        try {
            return await handle(request, env, { fetch: (u, i) => fetch(u, i), now: () => Date.now(), log: s => console.log(s) });
        } catch (e) {
            console.log(JSON.stringify({ evt: 'report', outcome: 'internal' }));
            return err(500, 'internal');
        }
    }
};
