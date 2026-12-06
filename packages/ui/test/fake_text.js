// SPDX-License-Identifier: MIT
'use strict';
// FAKE text engine for layout/scene tests: every character is size/2 px wide, lines size*1.25 px tall,
// glyphs go to one fake atlas (id 7). Same surface as TextEngine.
class FakeText {
    measure(s, st) { return Array.from(String(s)).length * st.size / 2; }
    metrics(st) { return { ascent: st.size * 0.8, descent: st.size * 0.2, lineHeight: Math.round(st.size * 1.25) }; }
    ellipsize(s, st, w) {
        s = String(s);
        if (this.measure(s, st) <= w) return s;
        const n = Math.max(0, Math.floor(w / (st.size / 2)) - 1);
        return Array.from(s).slice(0, n).join('') + '…';
    }
    wrap(s, st, w, maxLines) {
        const per = Math.max(1, Math.floor(w / (st.size / 2))), words = String(s).split(' '), lines = [];
        let line = '';
        words.forEach(word => { const t = line ? line + ' ' + word : word; if (t.length <= per) line = t; else { if (line) lines.push(line); line = word; } });
        if (line) lines.push(line);
        if (lines.length > maxLines) { const out = lines.slice(0, maxLines); out[maxLines - 1] = this.ellipsize(lines.slice(maxLines - 1).join(' '), st, w); return out; }
        return lines;
    }
    shape(s, st, x, y) {
        const q = [];
        Array.from(String(s)).forEach((ch, i) => { q.push(x + i * st.size / 2, y - st.size * 0.8, st.size / 2, st.size, 0, 0, 1, 1); });
        return { runs: new Map(q.length ? [[7, q]] : []), width: Array.from(String(s)).length * st.size / 2 };
    }
    atlas(id) { return id === 7 ? { w: 2, h: 2, alpha: Buffer.alloc(4, 255) } : null; }
}
module.exports = { FakeText: FakeText };
