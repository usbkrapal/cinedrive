// SPDX-License-Identifier: MIT
'use strict';
// Event-loop stall monitor (ADR-0034). A 250 ms timer on a monotonic clock: when it fires more than
// thresholdMs (500) late, the loop was blocked (a synchronous fsync, a long decode, a big JSON) and
// everything on it waited, the https relay included when it runs in the same process.
//
//   const m = createLoopMonitor({ log, intervalMs?, thresholdMs?, rateMs?, clock?, fields?, onStall? });
//   m.start(); m.stats() -> {count, maxMs, totalMs, last: [{ms, atMs}], since}; m.now(); m.stop();
//
// Logs WARN 'loop stall' {ms, ...fields()} at most once per rateMs (10 s); stalls in between are
// counted in the next line's `more`. fields() adds context (e.g. {relays: n}); it must not return
// URLs or secrets. onStall({ms}) is called for every stall. The timer is unref'd.

function monoMs() { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }

function createLoopMonitor(opts) {
    opts = opts || {};
    const log = opts.log || null;
    const intervalMs = opts.intervalMs > 0 ? opts.intervalMs : 250;
    const thresholdMs = opts.thresholdMs > 0 ? opts.thresholdMs : 500;
    const rateMs = opts.rateMs >= 0 ? opts.rateMs : 10000;
    const clock = typeof opts.clock === 'function' ? opts.clock : monoMs;
    const fields = typeof opts.fields === 'function' ? opts.fields : () => ({});
    const onStall = typeof opts.onStall === 'function' ? opts.onStall : null;
    let timer = null, last = 0, lastLog = -Infinity, more = 0;
    const st = { count: 0, maxMs: 0, totalMs: 0, last: [], since: 0 };

    function stall(ms, now) {
        st.count++;
        st.totalMs += ms;
        if (ms > st.maxMs) st.maxMs = ms;
        st.last.push({ ms: ms, atMs: Math.round(now) });
        if (st.last.length > 5) st.last.shift();
        if (onStall) { try { onStall({ ms: ms }); } catch (e) { /* diagnostics only */ } }
        if (!log) return;
        if (now - lastLog >= rateMs) {
            let extra = {};
            try { extra = fields() || {}; } catch (e) { extra = {}; }
            const f = Object.assign({ ms: ms }, extra);
            if (more) f.more = more;
            log.warn('loop stall', f);
            lastLog = now;
            more = 0;
        } else more++;
    }

    function tick() {
        const now = clock();
        const lag = Math.round(now - last - intervalMs);
        last = now;
        if (lag > thresholdMs) stall(lag, now);
    }

    return {
        start: () => {
            if (timer) return;
            last = clock();
            st.since = Math.round(last);
            timer = setInterval(tick, intervalMs);
            if (timer.unref) timer.unref();
        },
        stop: () => { if (timer) clearInterval(timer); timer = null; },
        /** test hook: one timer tick now */
        tick: tick,
        /** this monitor's clock (monotonic ms), for ages of stats().last */
        now: () => clock(),
        stats: () => ({ count: st.count, maxMs: st.maxMs, totalMs: st.totalMs, last: st.last.slice(), since: st.since })
    };
}

module.exports = { createLoopMonitor: createLoopMonitor };
