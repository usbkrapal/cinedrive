// SPDX-License-Identifier: MIT
'use strict';
// On-screen keyboard model (no drawing): layouts RU / EN / digits+symbols, shift, URL quick keys, a
// value with a cursor at the end, a length cap. The screen (apps/cinedrive/screen_keyboard.js) draws
// keys() as buttons and calls press(id). Pure and synchronous, so it is tested without a renderer.
//
//   const k = new Osk({ value: '', mode: 'url', layout: 'en', maxLength: 2048 });
//   k.keys()        -> [[{id, label, kind, wide?}]]   rows, top to bottom
//   k.press(id)     -> {changed, done}
//   k.value, k.display()   (secret mode masks all but the last character until 'reveal')
//
// Modes: 'text' (search; RU first), 'url' (EN, lower case, quick keys http:// https:// . : / in the
// bottom row, so every mode has 5 rows of 88 px keys in the 638 px app area),
// 'secret' (keys/passwords; EN, masked), 'digits'.

const LAYOUTS = {
    ru: ['йцукенгшщзхъ', 'фывапролджэ', 'ячсмитьбюё'],
    en: ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'],
    sym: ['-_.:/@?=&', '%#~+!*\'()', '[]{},;$^|"']
};
const DIGITS = '1234567890';
const URL_QUICK = ['http://', 'https://', '.', ':', '/'];

class Osk {
    /** @param {{value?: string, mode?: string, layout?: string, maxLength?: number}} [opts] */
    constructor(opts) {
        const o = opts || {};
        this.mode = ['text', 'url', 'secret', 'digits'].indexOf(o.mode) >= 0 ? o.mode : 'text';
        this.layout = o.layout === 'ru' || o.layout === 'en' || o.layout === 'sym' ? o.layout : (this.mode === 'text' ? 'ru' : 'en');
        this.maxLength = o.maxLength > 0 ? o.maxLength : 256;
        this.value = Array.from(String(o.value || '')).slice(0, this.maxLength).join('');
        this.shift = false;
        this.reveal = false;
        this.lastLetters = this.layout === 'sym' ? (this.mode === 'text' ? 'ru' : 'en') : this.layout;
    }
    /** Text shown in the field. */
    display() {
        if (this.mode !== 'secret' || this.reveal) return this.value;
        const chars = Array.from(this.value);
        return chars.map((c, i) => (i === chars.length - 1 ? c : '•')).join('');
    }
    /** @returns {Array<Array<{id:string, label:string, kind:string, wide?:number}>>} */
    keys() {
        const rows = [];
        const charKey = c => { const ch = this.shift ? c.toUpperCase() : c; return { id: 'c:' + ch, label: ch, kind: 'char' }; };
        rows.push(Array.from(DIGITS).map(c => ({ id: 'c:' + c, label: c, kind: 'char' })));
        if (this.mode !== 'digits') LAYOUTS[this.layout].forEach(r => rows.push(Array.from(r).map(c => (this.layout === 'sym' ? { id: 'c:' + c, label: c, kind: 'char' } : charKey(c)))));
        const ctl = [];
        if (this.mode !== 'digits') {
            if (this.layout !== 'sym') ctl.push({ id: 'shift', label: this.shift ? '↓' : '↑', kind: 'shift' });
            if (this.mode === 'text') ctl.push({ id: 'layout', label: this.lastLetters === 'ru' ? 'EN' : 'RU', kind: 'layout' });
            ctl.push({ id: 'sym', label: this.layout === 'sym' ? 'АБВ' : '#+=', kind: 'symbols' });
            if (this.mode !== 'url' && this.mode !== 'secret') ctl.push({ id: 'space', label: ' ', kind: 'space', wide: 3 });
        }
        if (this.mode === 'url') URL_QUICK.forEach(q => ctl.push({ id: 'q:' + q, label: q, kind: 'insert', wide: q.length > 2 ? 2 : 1 }));
        if (this.mode === 'secret') ctl.push({ id: 'reveal', label: this.reveal ? 'hide' : 'show', kind: 'reveal' });
        ctl.push({ id: 'back', label: '←', kind: 'back' }, { id: 'clear', label: 'clear', kind: 'clear', wide: 2 }, { id: 'done', label: 'done', kind: 'done', wide: 2 });
        rows.push(ctl);
        return rows;
    }
    _insert(s) {
        const room = this.maxLength - Array.from(this.value).length;
        if (room <= 0) return false;
        this.value += Array.from(s).slice(0, room).join('');
        return true;
    }
    /** @returns {{changed: boolean, done: boolean}} */
    press(id) {
        const r = { changed: false, done: false };
        id = String(id);
        if (id.indexOf('c:') === 0) { r.changed = this._insert(id.slice(2)); if (this.shift) this.shift = false; }
        else if (id.indexOf('q:') === 0) r.changed = this._insert(id.slice(2));
        else if (id === 'space') r.changed = this._insert(' ');
        else if (id === 'back') { const a = Array.from(this.value); if (a.length) { a.pop(); this.value = a.join(''); r.changed = true; } }
        else if (id === 'clear') { r.changed = this.value !== ''; this.value = ''; }
        else if (id === 'shift') this.shift = !this.shift;
        else if (id === 'layout') { this.lastLetters = this.lastLetters === 'ru' ? 'en' : 'ru'; this.layout = this.lastLetters; }
        else if (id === 'sym') this.layout = this.layout === 'sym' ? this.lastLetters : 'sym';
        else if (id === 'reveal') this.reveal = !this.reveal;
        else if (id === 'done') r.done = true;
        return r;
    }
}

module.exports = { Osk: Osk, LAYOUTS: LAYOUTS, URL_QUICK: URL_QUICK };
