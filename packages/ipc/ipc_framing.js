// SPDX-License-Identifier: MIT
'use strict';
// JSON-lines framing for the Unix sockets (ARCHITECTURE §4.1, PLAYER_RESEARCH §7): UTF-8 JSON,
// one object per line, at most 64 KiB per line (without the "\n").
//
//   const dec = new LineDecoder({ maxLine: 65536 });
//   const r = dec.push(chunk);   // {messages: [obj, ...], error: null | {code, detail}}
//       error codes: too_long (a line, or unterminated data, exceeds maxLine), bad_utf8,
//       bad_json, bad_message (valid JSON but not a plain object). After an error the decoder
//       is dead (every later push returns the same error): the caller closes the connection.
//       Empty lines and a trailing "\r" are ignored.
//   encodeLine(obj, maxLine) -> Buffer "json\n"; throws code too_long / bad_message.

const MAX_LINE = 64 * 1024;

class LineDecoder {
    constructor(opts) {
        this.maxLine = opts && opts.maxLine > 0 ? opts.maxLine : MAX_LINE;
        this.parts = [];
        this.pending = 0;
        this.error = null;
    }

    _fail(code, detail) {
        this.error = { code: code, detail: detail || '' };
        this.parts = [];
        this.pending = 0;
    }

    push(chunk) {
        const messages = [];
        if (this.error) return { messages: messages, error: this.error };
        if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(String(chunk), 'utf8');
        let start = 0;
        while (start < chunk.length) {
            const nl = chunk.indexOf(10, start);
            if (nl < 0) {
                const rest = chunk.length - start;
                if (this.pending + rest > this.maxLine) { this._fail('too_long', 'line exceeds ' + this.maxLine + ' bytes'); break; }
                this.parts.push(chunk.slice(start));
                this.pending += rest;
                break;
            }
            const piece = chunk.slice(start, nl);
            start = nl + 1;
            if (this.pending + piece.length > this.maxLine) { this._fail('too_long', 'line exceeds ' + this.maxLine + ' bytes'); break; }
            let line = this.parts.length ? Buffer.concat(this.parts.concat([piece]), this.pending + piece.length) : piece;
            this.parts = [];
            this.pending = 0;
            if (line.length && line[line.length - 1] === 13) line = line.slice(0, line.length - 1);
            if (!line.length) continue;
            const text = line.toString('utf8');
            if (text.indexOf('�') >= 0 && !Buffer.from(text, 'utf8').equals(line)) { this._fail('bad_utf8'); break; }
            let value;
            try { value = JSON.parse(text); } catch (e) { this._fail('bad_json'); break; }
            if (!value || typeof value !== 'object' || Array.isArray(value)) { this._fail('bad_message', 'not an object'); break; }
            messages.push(value);
        }
        return { messages: messages, error: this.error };
    }
}

function encodeLine(obj, maxLine) {
    const max = maxLine > 0 ? maxLine : MAX_LINE;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Object.assign(new Error('message must be an object'), { code: 'bad_message' });
    const json = JSON.stringify(obj);
    const buf = Buffer.from(json + '\n', 'utf8');
    if (buf.length - 1 > max) throw Object.assign(new Error('message exceeds ' + max + ' bytes'), { code: 'too_long' });
    return buf;
}

module.exports = { LineDecoder: LineDecoder, encodeLine: encodeLine, MAX_LINE: MAX_LINE };
