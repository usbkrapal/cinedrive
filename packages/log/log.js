// SPDX-License-Identifier: MIT
'use strict';
// Structured logger, one JSON object per line, with redaction (packages/log/redact.js).
//
//   const { createLogger } = require('../log/log');
//   const log = createLogger({ name: 'core', level: 'INFO' });
//   log.info('listening', { sock: path });  log.error('store failed', { err: e });
//   const sub = log.child('ipc');            // name "core.ipc"
//   const sub2 = log.child({ conn: 3 });     // extra fields on every line
//
// Levels: TRACE < DEBUG < INFO < WARN < ERROR < FATAL. Default level: opts.level, else
// $CINEDRIVE_LOG_LEVEL, else INFO. A line looks like
//   {"t":"2026-12-05T10:00:00.000Z","lvl":"INFO","name":"core","msg":"listening","sock":"/run/x"}
// The message and every field are redacted (no secrets, URLs host+path only). Field names that
// collide with t/lvl/name/msg get a leading "_". The sink defaults to process.stderr; sink errors
// are swallowed (logging never throws). createMemorySink() keeps lines for tests.
// createLogRing(limit) keeps the last `limit` lines in memory for error reports (ADR-0028):
//   const ring = createLogRing(300); createLogger({sink: ring.tee(defaultSink)}); ring.lines(200)
// Lines in the ring are the already-redacted log lines; the report composer redacts them again.

const { redactString, redactValue } = require('./redact');

const LEVELS = { TRACE: 10, DEBUG: 20, INFO: 30, WARN: 40, ERROR: 50, FATAL: 60 };
const NAMES = Object.keys(LEVELS);
const RESERVED = { t: 1, lvl: 1, name: 1, msg: 1 };

function levelValue(level) {
    if (typeof level === 'number' && isFinite(level)) return level;
    const key = String(level || '').toUpperCase();
    return Object.prototype.hasOwnProperty.call(LEVELS, key) ? LEVELS[key] : null;
}

function defaultSink(line) { process.stderr.write(line + '\n'); }

/**
 * @param {{name?: string, level?: string|number, sink?: function(string):void,
 *          clock?: function():number, fields?: Object}} [opts]
 */
function createLogger(opts) {
    opts = opts || {};
    const shared = {
        level: levelValue(opts.level) || levelValue(process.env.CINEDRIVE_LOG_LEVEL) || LEVELS.INFO,
        sink: typeof opts.sink === 'function' ? opts.sink : defaultSink,
        clock: typeof opts.clock === 'function' ? opts.clock : Date.now
    };
    return makeLogger(shared, String(opts.name || 'cinedrive'), opts.fields || null);
}

function makeLogger(shared, name, baseFields) {
    function emit(lvl, msg, fields) {
        if (LEVELS[lvl] < shared.level) return;
        try {
            const rec = { t: new Date(shared.clock()).toISOString(), lvl: lvl, name: name, msg: redactString(msg === undefined ? '' : msg) };
            addFields(rec, baseFields);
            if (fields instanceof Error) addFields(rec, { err: fields });
            else addFields(rec, fields);
            shared.sink(JSON.stringify(rec));
        } catch (e) { /* logging never throws */ }
    }
    const logger = {
        name: name,
        isEnabled: lvl => { const v = levelValue(lvl); return v !== null && v >= shared.level; },
        setLevel: lvl => { const v = levelValue(lvl); if (v !== null) shared.level = v; },
        getLevel: () => { for (let i = NAMES.length - 1; i >= 0; i--) if (LEVELS[NAMES[i]] <= shared.level) return NAMES[i]; return 'TRACE'; },
        child: sub => {
            if (sub && typeof sub === 'object') return makeLogger(shared, name, Object.assign({}, baseFields || {}, sub));
            return makeLogger(shared, sub ? name + '.' + sub : name, baseFields);
        }
    };
    NAMES.forEach(lvl => { logger[lvl.toLowerCase()] = (msg, fields) => emit(lvl, msg, fields); });
    return logger;
}

function addFields(rec, fields) {
    if (!fields || typeof fields !== 'object') return;
    const red = redactValue(fields);
    if (!red || typeof red !== 'object' || Array.isArray(red)) { rec._fields = red; return; }
    Object.keys(red).forEach(k => { rec[RESERVED[k] ? '_' + k : k] = red[k]; });
}

/** A sink that keeps lines in memory (tests, diagnostics). */
function createMemorySink(limit) {
    const max = limit || 10000, lines = [];
    const sink = line => { lines.push(line); if (lines.length > max) lines.shift(); };
    sink.lines = lines;
    sink.text = () => lines.join('\n');
    sink.records = () => lines.map(l => JSON.parse(l));
    return sink;
}

/**
 * In-memory ring of the last `limit` log lines (default 300), each cut to `maxChars` (default 2000).
 * ring.push(line); ring.lines(n?) -> newest n lines, oldest first; ring.tee(sink) -> a sink that
 * keeps the line and passes it on (sink errors are swallowed by the logger); ring.clear().
 */
function createLogRing(limit, maxChars) {
    const max = limit > 0 ? Math.floor(limit) : 300;
    const cut = maxChars > 0 ? Math.floor(maxChars) : 2000;
    const buf = [];
    const ring = {
        push: line => {
            const s = String(line);
            buf.push(s.length > cut ? s.slice(0, cut) + '…' : s);
            if (buf.length > max) buf.splice(0, buf.length - max);
        },
        lines: n => {
            const k = n === undefined ? buf.length : Math.max(0, Math.min(buf.length, Math.floor(n)));
            return buf.slice(buf.length - k);
        },
        size: () => buf.length,
        clear: () => { buf.length = 0; },
        tee: next => line => { ring.push(line); if (typeof next === 'function') next(line); }
    };
    return ring;
}

/** A logger that drops everything (default for libraries when no logger is passed). */
const silent = createLogger({ name: 'silent', level: 1000, sink: () => {} });

module.exports = { createLogger: createLogger, createMemorySink: createMemorySink, createLogRing: createLogRing, defaultSink: defaultSink, LEVELS: LEVELS, silent: silent };
