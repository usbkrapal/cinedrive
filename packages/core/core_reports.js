// SPDX-License-Identifier: MIT
'use strict';
// Error reports «Сообщить разработчику» (ADR-0028): previews held in memory, sending to the owner's
// relay, and an offline queue in Core's state dir.
//
//   const reports = createReports({ dir, http, relayUrl, clock, log, version, onChange });
//   reports.hold(body) -> {reportId, expiresInMs}      a composed body, kept for report.send
//   reports.newId() -> 16 hex characters
//   await reports.send(reportId) -> {reportId, status: 'sent'|'queued'|'rejected', relayId?, pending}
//   reports.pending() -> n (0..MAX_QUEUE); reports.relay() -> 'configured'|'none'
//   reports.open()  reads the queue, starts the retry timer; reports.close()
//   reports.onNetOk()  net.state became ok: try the queue (not more often than the backoff allows)
//   await reports.flush() -> number delivered
//
// Consent: nothing is sent unless the UI calls report.send with the id of a preview the user saw;
// report.send sends exactly that held body (the bytes shown in the preview). Queued reports are the
// same bytes, re-sent later without asking again (the user already pressed «Отправить»).
//
// Relay request (relay/report-worker/schema.md): POST <relayUrl>/report, Content-Type
// application/json, body = the report JSON. 2xx {ok:true, id} = delivered. Network failures,
// timeouts, 408, 429 and 5xx keep the report in the queue; so do 404 and 405, which mean the relay
// address is wrong or the Worker is gone (a configuration problem, cause 'HTTP_404'/'HTTP_405', logged
// as such), not that this report is bad. Any other 4xx is final ('rejected', not kept: the relay
// refused this report, sending it again would not help).
//
// Queue: <dir>/reports/<reportId>.json (0600) {schema:1, reportId, createdAt, attempts, lastTryAt,
// body}; at most MAX_QUEUE files (the oldest is dropped), older than MAX_AGE_MS dropped. Retries:
// on open (after START_DELAY_MS), when net.state turns ok, and every RETRY_TIMER_MS while something
// is queued; one report not more often than backoff(attempts) = min(6 h, 1 min * 2^attempts).
// Logs: report id, size, status, cause code only; never the body or the relay URL's path.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logSilent = require('../log/log').silent;

const MAX_QUEUE = 5;
const MAX_HELD = 4;
const HOLD_MS = 15 * 60000;
const MAX_AGE_MS = 30 * 86400000;
const SEND_TIMEOUT_MS = 15000;
const RETRY_TIMER_MS = 10 * 60000;
const START_DELAY_MS = 30000;
const ID_RE = /^[0-9a-f]{16}$/;
const RELAY_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function backoffMs(attempts) { return Math.min(6 * 3600000, 60000 * Math.pow(2, Math.max(0, Math.min(attempts, 12)))); }

function createReports(opts) {
    const o = opts || {};
    const log = o.log || logSilent;
    const clock = typeof o.clock === 'function' ? o.clock : Date.now;
    const relayUrl = typeof o.relayUrl === 'string' ? o.relayUrl.replace(/\/+$/, '') : '';
    const qdir = o.dir ? path.join(o.dir, 'reports') : null;
    const held = new Map();          // reportId -> {body, at}
    const done = new Map();          // reportId -> {status, relayId} (sent or rejected; a repeated send answers the same)
    let queue = [];                  // [{reportId, createdAt, attempts, lastTryAt, body}] oldest first
    let timer = null, startTimer = null, flushing = null, opened = false;

    const notify = delivered => { if (typeof o.onChange === 'function') { try { o.onChange({ pending: queue.length, delivered: delivered | 0 }); } catch (e) { /* event only */ } } };

    function newId() { return crypto.randomBytes(8).toString('hex'); }

    function hold(reportId, body) {
        const now = clock();
        held.forEach((v, k) => { if (now - v.at > HOLD_MS) held.delete(k); });
        while (held.size >= MAX_HELD) held.delete(held.keys().next().value);
        held.set(reportId, { body: body, at: now });
        return { reportId: reportId, expiresInMs: HOLD_MS };
    }

    /* ---------- queue files ---------- */
    function fileOf(id) { return path.join(qdir, id + '.json'); }
    function ensureDir() {
        if (!qdir) return false;
        try { fs.mkdirSync(qdir, 0o700); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
        return true;
    }
    function writeEntry(e) {
        if (!ensureDir()) return;
        const tmp = fileOf(e.reportId) + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ schema: 1, reportId: e.reportId, createdAt: e.createdAt, attempts: e.attempts, lastTryAt: e.lastTryAt, body: e.body }), { mode: 0o600 });
        fs.renameSync(tmp, fileOf(e.reportId));
    }
    function removeEntry(id) {
        queue = queue.filter(x => x.reportId !== id);
        if (!qdir) return;
        try { fs.unlinkSync(fileOf(id)); } catch (e) { /* already gone */ }
    }
    function readQueue() {
        queue = [];
        if (!qdir) return;
        let names = [];
        try { names = fs.readdirSync(qdir); } catch (e) { return; }
        const now = clock();
        names.forEach(n => {
            const full = path.join(qdir, n);
            if (/\.tmp$/.test(n)) { try { fs.unlinkSync(full); } catch (e) { /* ignore */ } return; }
            const m = /^([0-9a-f]{16})\.json$/.exec(n);
            if (!m) return;
            let doc = null;
            try { doc = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) { doc = null; }
            if (!doc || doc.schema !== 1 || doc.reportId !== m[1] || typeof doc.body !== 'string' || typeof doc.createdAt !== 'number' || now - doc.createdAt > MAX_AGE_MS) {
                try { fs.unlinkSync(full); } catch (e) { /* ignore */ }
                return;
            }
            queue.push({ reportId: doc.reportId, createdAt: doc.createdAt, attempts: doc.attempts | 0, lastTryAt: doc.lastTryAt | 0, body: doc.body });
        });
        queue.sort((a, b) => a.createdAt - b.createdAt);
        while (queue.length > MAX_QUEUE) removeEntry(queue[0].reportId);
    }
    function enqueue(id, body, now) {
        if (queue.some(x => x.reportId === id)) return;
        while (queue.length >= MAX_QUEUE) {
            log.info('report queue full: oldest dropped', { reportId: queue[0].reportId });
            removeEntry(queue[0].reportId);
        }
        const e = { reportId: id, createdAt: now, attempts: 1, lastTryAt: now, body: body };
        queue.push(e);
        try { writeEntry(e); } catch (err) { log.warn('report not saved', { reportId: id, code: err && err.code }); }
        armTimer();
    }

    /* ---------- sending ---------- */
    /** -> {result: 'sent'|'retry'|'rejected', relayId?, cause?} */
    async function post(body) {
        if (!relayUrl) return { result: 'retry', cause: 'NO_RELAY' };
        let r;
        try {
            r = await o.http.request({
                method: 'POST', url: relayUrl + '/report', body: body,
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'CINEDRIVE/' + String(o.version || '0').slice(0, 32) },
                timeoutMs: SEND_TIMEOUT_MS, maxBytes: 4096, followRedirects: false, retry: false
            });
        } catch (e) {
            const c = e && (typeof e.cause === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.cause) ? e.cause : /^[A-Z0-9_]{1,40}$/.test(String(e && e.code)) ? String(e.code) : 'ENET');
            return { result: 'retry', cause: c };
        }
        const st = r && r.status | 0;
        if (st >= 200 && st < 300) {
            let doc = null;
            try { doc = JSON.parse(Buffer.isBuffer(r.body) ? r.body.toString('utf8') : String(r.body || '')); } catch (e) { doc = null; }
            if (doc && doc.ok === true) return { result: 'sent', relayId: typeof doc.id === 'string' && RELAY_ID_RE.test(doc.id) ? doc.id : undefined };
            return { result: 'retry', cause: 'BAD_REPLY' };
        }
        if (st === 408 || st === 429 || st >= 500) return { result: 'retry', cause: 'HTTP_' + st };
        if (st === 404 || st === 405) return { result: 'retry', cause: 'HTTP_' + st, misconfigured: true };
        return { result: 'rejected', cause: 'HTTP_' + st };
    }

    async function send(reportId) {
        if (done.has(reportId)) return Object.assign({ reportId: reportId }, done.get(reportId), { pending: queue.length });
        const q = queue.filter(x => x.reportId === reportId)[0];
        const h = held.get(reportId);
        if (!h && !q) return null;                 // caller: `expired`
        const body = h ? h.body : q.body;
        const now = clock();
        const r = await post(body);
        held.delete(reportId);
        if (r.result === 'sent') {
            removeEntry(reportId);
            const rec = { status: 'sent' };
            if (r.relayId) rec.relayId = r.relayId;
            done.set(reportId, rec);
            log.info('report sent', { reportId: reportId, bytes: Buffer.byteLength(body, 'utf8') });
            notify(0);
            return Object.assign({ reportId: reportId }, rec, { pending: queue.length });
        }
        if (r.result === 'rejected') {
            removeEntry(reportId);
            done.set(reportId, { status: 'rejected' });
            log.warn('report rejected by the relay', { reportId: reportId, cause: r.cause });
            notify(0);
            return { reportId: reportId, status: 'rejected', pending: queue.length };
        }
        if (q) { q.attempts++; q.lastTryAt = now; try { writeEntry(q); } catch (e) { /* kept in memory */ } } else enqueue(reportId, body, now);
        if (r.misconfigured) log.warn('report queued: the relay address answers ' + r.cause + ' (wrong CINEDRIVE_REPORT_URL or Worker removed?)', { reportId: reportId, cause: r.cause });
        else log.info('report queued', { reportId: reportId, cause: r.cause });
        notify(0);
        return { reportId: reportId, status: 'queued', pending: queue.length };
    }

    function flush() {
        if (flushing) return flushing;
        if (!relayUrl || !queue.length) return Promise.resolve(0);
        flushing = (async () => {
            let delivered = 0;
            const now = clock();
            const due = queue.filter(x => now - x.lastTryAt >= backoffMs(x.attempts - 1));
            for (const e of due) {
                const r = await post(e.body);
                if (r.result === 'sent') {
                    removeEntry(e.reportId);
                    done.set(e.reportId, r.relayId ? { status: 'sent', relayId: r.relayId } : { status: 'sent' });
                    delivered++;
                    log.info('queued report sent', { reportId: e.reportId });
                } else if (r.result === 'rejected') {
                    removeEntry(e.reportId);
                    done.set(e.reportId, { status: 'rejected' });
                    log.warn('queued report rejected by the relay', { reportId: e.reportId, cause: r.cause });
                } else {
                    e.attempts++;
                    e.lastTryAt = clock();
                    try { writeEntry(e); } catch (err) { /* kept in memory */ }
                    break;                          // still offline: the rest waits too
                }
            }
            if (delivered || !queue.length) notify(delivered);
            return delivered;
        })().then(n => { flushing = null; armTimer(); return n; }, e => { flushing = null; log.warn('report flush failed', { err: e }); return 0; });
        return flushing;
    }

    function armTimer() {
        if (!opened) return;
        if (!queue.length || !relayUrl) { if (timer) { clearInterval(timer); timer = null; } return; }
        if (timer) return;
        timer = setInterval(() => { flush(); }, RETRY_TIMER_MS);
        if (timer.unref) timer.unref();
    }

    return {
        newId: newId,
        hold: hold,
        isId: id => ID_RE.test(String(id)),
        send: send,
        flush: flush,
        pending: () => queue.length,
        relay: () => (relayUrl ? 'configured' : 'none'),
        onNetOk: () => { if (queue.length && relayUrl) flush(); },
        open: () => {
            opened = true;
            try { readQueue(); } catch (e) { log.warn('report queue unreadable', { code: e && e.code }); queue = []; }
            if (queue.length && relayUrl) {
                startTimer = setTimeout(() => { startTimer = null; flush(); }, o.startDelayMs !== undefined ? o.startDelayMs : START_DELAY_MS);
                if (startTimer.unref) startTimer.unref();
            }
            armTimer();
        },
        close: () => {
            opened = false;
            if (timer) clearInterval(timer);
            if (startTimer) clearTimeout(startTimer);
            timer = null; startTimer = null;
            held.clear();
        }
    };
}

module.exports = { createReports: createReports, MAX_QUEUE: MAX_QUEUE, HOLD_MS: HOLD_MS, backoffMs: backoffMs };
