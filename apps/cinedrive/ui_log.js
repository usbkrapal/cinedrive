// SPDX-License-Identifier: MIT
'use strict';
// The UI's own log tail for «Сообщить разработчику» (ADR-0028): the kit's log wrapped so the last
// MAX_LINES info / warn / error lines also stay in memory (never on disk). Each line is redacted
// (packages/log/redact.js: URLs to their host, key/token/password values masked), control characters
// become spaces (report.preview refuses them) and it is cut to MAX_CHARS. Core redacts them again.
const { redactString } = require('../../packages/log/redact');

const MAX_LINES = 80;          // report.preview uiLog: <= 80 strings
const MAX_CHARS = 400;         // ... of <= 400 characters each
// C0, DEL, C1, and the line / paragraph separators
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/** One log entry -> a safe single line (no control characters, redacted, <= MAX_CHARS). */
function cleanLine(s) {
    let x = String(s == null ? '' : s).replace(CONTROL_RE, ' ');
    try { x = redactString(x); } catch (e) { x = '[unprintable]'; }
    x = String(x).replace(CONTROL_RE, ' ').trim();
    return x.length > MAX_CHARS ? x.slice(0, MAX_CHARS - 1) + '…' : x;
}

/** "10:15:03" (UTC) from epoch ms. */
function hms(ms) {
    const d = new Date(ms), two = n => (n < 10 ? '0' : '') + n;
    return isFinite(d.getTime()) ? two(d.getUTCHours()) + ':' + two(d.getUTCMinutes()) + ':' + two(d.getUTCSeconds()) : '--:--:--';
}

/**
 * @param {Object} log the kit's log ({info, warn, error, ...})
 * @param {function(): number} [now]
 * @returns {{log: Object, tail: function(number=): string[]}} log: forwards everything to the original
 *   and records info / warn / error; tail(n): the last n (<= 80) lines, oldest first
 */
function createUiLog(log, now) {
    const base = log || {};
    const clock = now || Date.now;
    const ring = [];
    function record(level, args) {
        try {
            const text = Array.prototype.map.call(args, a => (a && a.stack ? a.message : String(a))).join(' ');
            ring.push(cleanLine(hms(clock()) + ' ' + level + ' ' + text));
            if (ring.length > MAX_LINES) ring.splice(0, ring.length - MAX_LINES);
        } catch (e) { /* the tail is best effort; logging itself must never fail */ }
    }
    const out = Object.create(base);
    ['info', 'warn', 'error'].forEach(level => {
        out[level] = function () {
            record(level === 'info' ? 'I' : level === 'warn' ? 'W' : 'E', arguments);
            if (typeof base[level] === 'function') return base[level].apply(base, arguments);
            return undefined;
        };
    });
    return {
        log: out,
        tail(n) { const k = Math.max(0, Math.min(MAX_LINES, n == null ? MAX_LINES : n)); return k ? ring.slice(-k) : []; }
    };
}

module.exports = { createUiLog: createUiLog, cleanLine: cleanLine, MAX_LINES: MAX_LINES, MAX_CHARS: MAX_CHARS };
