// SPDX-License-Identifier: MIT
'use strict';
// «Сообщить разработчику» in the UI (ADR-0028, docs/UI.md): where the button appears (sources failure
// note, player error state, a failed settings test, Diagnostics), the preview screen (the exact body,
// sent only by «Отправить»), the result states, the park gate, the UI log tail (redacted, no control
// characters), and the «← Назад» header button of nested screens. FAKE Core (dev/fake_core.js, no relay
// behind it), FAKE timers; desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const R = require('../screen_report');
const { createUiLog, cleanLine } = require('../ui_log');
const api = require('../../../packages/core_api/schemas');

const wait = ms => new Promise(r => setTimeout(r, ms));

/**
 * Opens a movie's sources with the FAKE Core and no player and starts the first source. playback.prepare
 * fails with an UNKNOWN error (upstream 'relay': a fault of CINEDRIVE itself, the error rule) unless
 * known === true: then the FAKE Core's own player_down (no player socket) stays.
 */
async function failedPlay(h, known) {
    if (known !== true) {
        const call = h.app.core.call.bind(h.app.core);
        h.app.core.call = function (name) {
            if (name === 'playback.prepare') return Promise.reject(Object.assign(new Error('FIXTURE relay'), { code: 'upstream', detail: 'relay' }));
            return call.apply(null, arguments);
        };
    }
    h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', autoplay: false, resume: false });
    await h.settle(); await wait(30); await h.settle();
    const s = h.top();
    s.play(Array.from(s.model.byId.values())[0]);
    await h.settle(); await wait(20); await h.settle();
    return s;
}
/** Counts Core calls by name from now on. */
function countCalls(h) {
    const n = {};
    const call = h.app.core.call.bind(h.app.core);
    h.app.core.call = function (name) { n[name] = (n[name] || 0) + 1; return call.apply(null, arguments); };
    return n;
}

describe('UI log tail for reports (ui_log.js)', () => {
    it('keeps the last 80 lines, redacted, without control characters, each <= 400 chars', () => {
        const seen = [];
        const l = createUiLog({ info: m => seen.push(m), warn: m => seen.push(m), error: m => seen.push(m) }, () => 0);
        l.log.warn('fetch http://user:pw@parser.example.invalid:9117/api?apikey=FIXTURE_KEY failed\nsecond line\u0007');
        assert.strictEqual(seen.length, 1, 'still forwarded to the kit log');
        const line = l.tail()[0];
        assert.ok(/^00:00:00 W fetch http:\/\/parser\.example\.invalid:9117\/api/.test(line), line);
        assert.ok(line.indexOf('FIXTURE_KEY') < 0 && line.indexOf('pw@') < 0, 'secret and userinfo gone: ' + line);
        assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(line), 'no control characters');
        for (let i = 0; i < 100; i++) l.log.info('line ' + i + ' ' + 'x'.repeat(500));
        const t = l.tail();
        assert.strictEqual(t.length, 80);
        assert.ok(/line 99 /.test(t[79]) && /line 20 /.test(t[0]), 'oldest first, newest last');
        assert.ok(t.every(x => x.length <= 400));
        assert.deepStrictEqual(l.tail(2), t.slice(-2));
        assert.strictEqual(cleanLine('a\r\nb'), 'a b');
    });
});

describe('report.preview arguments and the readable body', () => {
    const fakeApp = (o) => Object.assign({
        version: '0.1.3', settings: { 'playback.drivingMode': 'pause' },
        drive: { parked: () => true, reason: () => 'parked' },
        uiLog: { tail: () => ['10:00:00 I ok'] }
    }, o || {});
    it('sanitizes codes, causes and screens to the contract and passes the contract check', () => {
        const a = R.previewArgs(fakeApp(), { kind: 'error', origin: 'sources', screen: 'details:movie:1',
            error: { code: 'sources.playFailed:bad code/x', cause: 'not a cause', op: 'playback.prepare', screen: 'sources', at: 1700000000000.5, title: 'T\u0000itle', message: 'Не удалось\nзапустить', detail: 'x'.repeat(300) } });
        assert.strictEqual(a.error.code, 'sources.playFailed:bad_code_x');
        assert.strictEqual(a.error.cause, undefined, 'an invalid cause is left out');
        assert.strictEqual(a.error.at, 1700000000000);
        assert.strictEqual(a.error.title, 'T itle');
        assert.strictEqual(a.error.message, 'Не удалось запустить');
        assert.strictEqual(a.error.detail.length, 200);
        assert.deepStrictEqual(a.app, { version: '0.1.3', park: 'parked', screen: 'details', drivingMode: 'pause' });
        assert.deepStrictEqual(a.uiLog, ['10:00:00 I ok']);
        const v = api.validateArgs('report.preview', a);
        assert.ok(v.ok, JSON.stringify(v));
        assert.strictEqual(R.previewArgs(fakeApp({ drive: { parked: () => false, reason: () => 'moving' } }), {}).app.park, 'driving');
        assert.strictEqual(R.previewArgs(fakeApp({ drive: { parked: () => false, reason: () => 'no_platform' } }), {}).app.park, 'unknown');
        const m = R.previewArgs(fakeApp(), { origin: 'nowhere' });
        assert.strictEqual(m.kind, 'manual'); assert.strictEqual(m.origin, 'diagnostics'); assert.strictEqual(m.error, undefined);
    });
    it('keeps the UI tail inside its byte share (Cyrillic lines are 2 bytes a character)', () => {
        const lines = []; for (let i = 0; i < 80; i++) lines.push(String(i).padStart(2, '0') + ' ' + 'ж'.repeat(390));
        const a = R.previewArgs(fakeApp({ uiLog: { tail: () => lines } }), {});
        const bytes = a.uiLog.reduce((s, l) => s + Buffer.byteLength(l), 0);
        assert.ok(bytes <= R.UI_LOG_BYTES && a.uiLog.length > 10, bytes + ' / ' + a.uiLog.length);
        assert.strictEqual(a.uiLog[a.uiLog.length - 1], lines[79], 'the newest lines are kept');
        assert.ok(api.validateArgs('report.preview', a).ok);
        assert.ok(api.fitsLine({ id: 1, cmd: 'report.preview', args: a }), 'the request fits the 64 KiB line');
    });
    it('the film sound\'s facts are the last UI lines, within 80 lines and the byte share; a broken source costs nothing', () => {
        const log = []; for (let i = 0; i < 80; i++) log.push('10:00:' + i + ' I line');
        const uiLog = { tail: n => log.slice(-n) }, snd = []; for (let i = 0; i < 25; i++) snd.push('snd a-' + i + ' rot len=86000 reply=OK end=rotated');
        const facts = snd.concat('sound: state=playing opens=25 clock ok=9 file=0 state=0 route=playing');
        const a = R.previewArgs(fakeApp({ uiLog: uiLog, soundStats: { summaryLines: () => facts } }), {});
        assert.strictEqual(a.uiLog.length, 80);
        assert.deepStrictEqual(a.uiLog.slice(-26), facts);
        assert.strictEqual(a.uiLog[53], log[79]);
        assert.ok(api.validateArgs('report.preview', a).ok);
        assert.strictEqual(R.previewArgs(fakeApp({ uiLog: uiLog, soundStats: { summaryLines() { throw new Error('x'); } } }), {}).uiLog.length, 80);
    });
    it('shows every key and value of the body as lines', () => {
        const body = { schema: 1, error: { code: 'x', cause: null }, logs: { core: ['a', 'b'], ui: [] }, list: [{ k: 1 }] };
        const lines = R.readableLines(JSON.stringify(body)).map(l => '  '.repeat(l.depth) + l.text);
        assert.deepStrictEqual(lines, ['schema: 1', 'error:', '  code: x', '  cause: null', 'logs:', '  core: (2)', '    – a', '    – b', '  ui: []', 'list: (1)', '  #1:', '    k: 1']);
        assert.deepStrictEqual(R.readableLines('not json').map(l => l.text), ['not json']);
    });
});

describe('«Сообщить разработчику» flows (FAKE Core)', () => {
    it('sources: a failed start keeps a note with the button; the preview shows the exact body; «Отправить» sends it once', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness();
        try {
            const s = await failedPlay(h);
            assert.ok(/^Не удалось запустить/.test(s.model.note), s.model.note);
            assert.ok(h.find('src:report'), 'button beside the failure note');
            const calls = countCalls(h);
            h.press('src:report'); await h.settle();
            const r = h.top();
            assert.strictEqual(r.id, 'report');
            assert.strictEqual(r.model.phase, 'preview');
            assert.strictEqual(calls['report.send'] || 0, 0, 'nothing sent by opening the preview');
            const body = JSON.parse(r.model.preview.text);
            assert.strictEqual(body.origin, 'sources');
            assert.strictEqual(body.error.code, 'sources.playFailed:upstream');
            assert.strictEqual(body.error.title, 'FIXTURE movie');
            assert.strictEqual(body.drive.park, 'parked');
            assert.strictEqual(body.drive.screen, 'sources');
            assert.ok(h.find('rep:b0') && h.find('rep:send') && h.find('rep:cancel') && h.find('hdr:back'));
            assert.strictEqual(h.host.focus.currentKey, 'rep:b0', 'focus on the content, not on «Отправить»');
            // the body on screen: every line of the readable form is drawn somewhere in the blocks
            const texts = []; h.find('rep:body').walk(n => { if (n.kind === 'text') texts.push(n.props.text); });
            assert.ok(texts.indexOf('code: sources.playFailed:upstream') >= 0, 'error code shown');
            assert.ok(texts.length >= r.model.lines.length);
            h.press('rep:send'); await h.settle();
            assert.strictEqual(calls['report.send'], 1);
            assert.strictEqual(r.model.phase, 'sent');
            assert.ok(/^Отправлено, № FAKE-/.test(h.find('rep:status').props.text), h.find('rep:status').props.text);
            assert.ok(!h.find('rep:send'), 'no second send');
            r.send(); await h.settle();
            assert.strictEqual(calls['report.send'], 1, 'a second press sends nothing');
            assert.strictEqual(h.host.focus.currentKey, 'rep:done');
            h.press('rep:done');
            assert.strictEqual(h.top().id, 'sources');
        } finally { await h.stop(); }
    });
    it('consent: every character of a long Core log line (1000 chars) and a long status string is on screen, nothing ellipsized', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness();
        try {
            await failedPlay(h);
            const LONG = '{"t":"2026-12-06T10:00:00.000Z","lvl":"WARN","name":"core","msg":"parser failed","detail":"' +
                Array.from({ length: 100 }, (x, i) => 'retry' + i).join(' ') + ' ' + 'X'.repeat(160) + ' ';
            const LINE = (LONG + 'z'.repeat(1000)).slice(0, 988) + 'TAIL_VISIBLE';
            const call = h.app.core.call.bind(h.app.core);
            h.app.core.call = function (name) {
                const p = call.apply(null, arguments);
                if (name !== 'report.preview') return p;
                return p.then(r => {
                    const b = JSON.parse(r.text);
                    b.logs.core.push(LINE);
                    b.net.note = 'n'.repeat(400) + ' ' + 'm '.repeat(300) + 'END_OF_NOTE';
                    const text = JSON.stringify(b);
                    return Object.assign({}, r, { text: text, bytes: Buffer.byteLength(text) });
                });
            };
            h.press('src:report'); await h.settle(); await wait(20); await h.settle();
            const r = h.top();
            assert.strictEqual(r.model.phase, 'preview');
            assert.ok(LINE.length === 1000 && JSON.parse(r.model.preview.text).logs.core.indexOf(LINE) >= 0);
            // rows per readable line, in order, from the laid-out text nodes
            const rows = {};
            h.find('rep:body').walk(n => {
                if (n.kind !== 'text') return;
                const m = /^rep:l(\d+)(?:\.(\d+))?$/.exec(n.key);
                assert.ok(m, n.key);
                const drawn = (n._lines || [n.props.text]).join(' ');
                assert.ok(drawn.indexOf('…') < 0, 'nothing ellipsized: ' + n.key + ' ' + drawn.slice(-40));
                assert.strictEqual((n._lines || []).length <= 1, true, 'one row per node');
                (rows[m[1]] = rows[m[1]] || []).push(n.props.text);
            });
            const squash = s => s.replace(/\s+/g, '');
            r.model.lines.forEach((l, i) => {
                assert.ok(rows[i], 'line ' + i + ' drawn: ' + l.text.slice(0, 40));
                assert.strictEqual(squash(rows[i].join('')), squash(l.text), 'line ' + i + ' drawn in full');
            });
            const all = Object.keys(rows).map(k => rows[k].join(' ')).join('\n');
            assert.ok(all.indexOf('TAIL_VISIBLE') >= 0 && all.indexOf('END_OF_NOTE') >= 0);
        } finally { await h.stop(); }
    });
    it('no relay in this build: «Отправка отчётов не настроена», no «Отправить»', async () => {
        const h = await startHarness({ reportRelay: 'none' });
        try {
            h.app.openReport({ kind: 'manual', origin: 'diagnostics' }); await h.settle();
            assert.strictEqual(h.top().model.preview.relay, 'none');
            assert.strictEqual(h.find('rep:status').props.text, 'Отправка отчётов не настроена');
            assert.ok(!h.find('rep:send'));
            assert.ok(h.find('rep:b0'), 'the content is still shown');
        } finally { await h.stop(); }
    });
    it('offline: «Сохранено, отправится при появлении связи»; delivered later: a short toast, pending 0', async () => {
        const h = await startHarness({ reportRelay: 'offline' });
        try {
            h.app.openReport({ kind: 'manual', origin: 'diagnostics' }); await h.settle();
            h.press('rep:send'); await h.settle();
            assert.strictEqual(h.top().model.phase, 'queued');
            assert.strictEqual(h.find('rep:status').props.text, 'Сохранено, отправится при появлении связи');
            await wait(20); await h.settle();
            assert.strictEqual(h.app.reports.pending, 1);
            h.press('rep:done'); await h.settle();
            h.app.open('diag'); await h.settle(); await h.settle();
            assert.ok(h.top().lines().some(l => l[1] === 'Отчётов ждут отправки: 1'), 'Diagnostics shows the queue');
            h.fake.deliverReports(); await wait(20); await h.settle(2);
            assert.strictEqual(h.app.reports.pending, 0);
            assert.strictEqual(h.find('toast:label').props.text, 'Сохранённые отчёты отправлены: 1');
        } finally { await h.stop(); }
    });
    it('rejected by the relay: says so; an expired preview is composed again and needs a new press', async () => {
        const h = await startHarness({ reportRelay: 'reject' });
        try {
            h.app.openReport({}); await h.settle();
            h.press('rep:send'); await h.settle();
            assert.strictEqual(h.find('rep:status').props.text, 'Сервер отчётов не принял этот отчёт');
            h.host.back('t'); await h.settle();
            const calls = countCalls(h);
            const call = h.app.core.call;
            let once = true;
            h.app.core.call = function (name) {
                if (name === 'report.send' && once) { once = false; return Promise.reject(Object.assign(new Error('expired'), { code: 'expired' })); }
                return call.apply(null, arguments);
            };
            h.app.openReport({}); await h.settle();
            const r = h.top(), first = r.model.preview.reportId;
            h.press('rep:send'); await h.settle();
            assert.strictEqual(r.model.phase, 'preview', 'shown again, not sent');
            assert.notStrictEqual(r.model.preview.reportId, first, 'a new preview');
            assert.strictEqual(h.find('rep:status').props.text, 'Отчёт устарел и собран заново: проверьте и отправьте ещё раз');
            assert.strictEqual(calls['report.preview'], 2);
            assert.ok(h.find('rep:send'));
        } finally { await h.stop(); }
    });
    it('while moving: no report buttons, openReport refuses, an open preview hides its content and cannot send', async () => {
        const h = await startHarness();
        try {
            const s = await failedPlay(h);
            assert.ok(h.find('src:report'));
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.top(), s);
            assert.ok(!h.find('src:report'), 'not offered while driving');
            assert.ok(/только на стоянке/.test(h.find('src:report:why').props.text), 'a dim line says why');
            assert.strictEqual(h.app.openReport({}), null);
            assert.strictEqual(h.top().id, 'sources');
            h.gate.set(true); await h.settle();
            h.press('src:report'); await h.settle();
            const r = h.top(), calls = countCalls(h);
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.find('rep:status').props.text, 'Отчёт можно посмотреть и отправить только на стоянке');
            assert.ok(!h.find('rep:send') && !h.find('rep:body'), 'nothing to read or send while driving');
            r.send(); await h.settle();
            assert.strictEqual(calls['report.send'] || 0, 0);
            h.gate.set(true); await h.settle();
            assert.ok(h.find('rep:send') && h.find('rep:body'), 'back at a stop: the preview again');
        } finally { await h.stop(); }
    });
    it('a Core without the report command (API 1.1): no error buttons; Diagnostics keeps its button, which says why', async () => {
        const h = await startHarness();
        try {
            h.app.core.hello.caps = h.app.core.hello.caps.filter(c => c !== 'report' && c !== 'api/1.2');
            await failedPlay(h);
            assert.ok(h.top().model.note && !h.find('src:report'));
            assert.strictEqual(h.find('src:report:why').props.text, 'Эта версия службы CINEDRIVE не принимает отчёты');
            h.app.open('diag'); await h.settle();
            assert.ok(h.find('diag:report'), 'Diagnostics: the button is always there');
            assert.strictEqual(h.find('diag:report:why').props.text, 'Эта версия службы CINEDRIVE не принимает отчёты');
            h.press('diag:report'); await h.settle();
            assert.strictEqual(h.top().id, 'diag', 'no preview');
            assert.strictEqual(h.find('toast:label').props.text, 'Эта версия службы CINEDRIVE не принимает отчёты');
        } finally { await h.stop(); }
    });
    it('Settings: a KNOWN failed «Проверить» (DNS) is its result alone; an UNKNOWN one offers the button under its result; origin settings', async () => {
        const h = await startHarness({ netFault: 'dns' });
        try {
            h.app.open('settings', { cat: 'parsers' }); await h.settle();
            const btn = h.top().model && h.find('set:testbtn:parser:' + h.fake.settings.parsers[0].entryId);
            h.press(btn.key); await h.settle();
            const k = 'parser:' + h.fake.settings.parsers[0].entryId;
            assert.ok(/DNS/.test(h.find('set:testres:' + k).props.text), h.find('set:testres:' + k).props.text);
            assert.ok(!h.find('set:report:' + k) && !h.find('set:report:' + k + ':why'), 'a known error: no button');
            const call = h.app.core.call.bind(h.app.core);
            h.app.core.call = function (name) {
                if (name === 'settings.test') return Promise.reject(Object.assign(new Error('FIXTURE'), { code: 'internal' }));
                return call.apply(null, arguments);
            };
            h.press(btn.key); await h.settle();
            assert.strictEqual(h.find('set:testres:' + k).props.text, 'Проверка: Неизвестная ошибка: internal');
            assert.ok(h.find('set:report:' + k), 'button under the failed result');
            h.press('set:report:' + k); await h.settle();
            const body = JSON.parse(h.top().model.preview.text);
            assert.strictEqual(body.origin, 'settings');
            assert.strictEqual(body.error.code, 'settings.test:internal');
            assert.strictEqual(body.error.operation, 'settings.test:parser');
        } finally { await h.stop(); }
    });
    it('Diagnostics: «Отправить отчёт» opens a manual report', async () => {
        const h = await startHarness();
        try {
            h.app.open('diag'); await h.settle();
            h.press('diag:report'); await h.settle();
            const body = JSON.parse(h.top().model.preview.text);
            assert.strictEqual(body.origin, 'diagnostics');
            assert.strictEqual(body.error, null);
            assert.strictEqual(body.status.reportKind, 'manual');
        } finally { await h.stop(); }
    });
    it('player error state: «Сообщить разработчику» beside «Повторить»; not while moving', async () => {
        const h = await startHarness();
        try {
            h.app.open('player', { session: 'FIXTURE-session', startMs: 0, item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', sourceId: 'x' });
            await h.settle(); await wait(30); await h.settle();
            const p = h.top();
            assert.ok(p.model.error, 'no player: error state');
            // no player socket (player_down): CINEDRIVE's own player is not there, an UNKNOWN error (the error rule)
            assert.strictEqual(p.model.error.code, 'player_down');
            assert.ok(h.find('pl:retry') && h.find('pl:report'));
            // a KNOWN one: named in the status line, no report button
            p.model.error = Object.assign({}, p.model.error, { code: 'source_gone' }); h.host.refresh(p); await h.settle();
            assert.ok(h.find('pl:retry') && !h.find('pl:report'));
            // an UNKNOWN one (the error rule): «Сообщить разработчику» beside «Повторить»
            p.model.error = Object.assign({}, p.model.error, { code: 'decoder_init' }); h.host.refresh(p); await h.settle();
            assert.ok(h.find('pl:retry') && h.find('pl:report'));
            assert.ok(!h.find('pl:rew2') && !h.find('pl:fwd2'), 'room for the error buttons');
            const ctl = h.find('pl:ctl').frame, safe = h.host.view.safe;
            assert.ok(ctl.x >= safe.x && ctl.x + ctl.w <= safe.x + safe.w, 'controls inside the layer ' + JSON.stringify(ctl));
            const errAt = p.model.errorAt;
            assert.ok(errAt > 0, 'the error time is recorded when the error happens');
            await wait(40);
            const a = p.reportArgs();
            assert.strictEqual(a.origin, 'player');
            assert.strictEqual(a.error.at, errAt, 'the report carries the error time, not the time of the press');
            assert.ok(Date.now() - a.error.at >= 30);
            assert.strictEqual(a.error.code, 'player.error:decoder_init');
            h.gate.set(false); await h.settle();
            assert.ok(!h.find('pl:report'));
        } finally { await h.stop(); }
    });
});

describe('header with a long title', () => {
    it('Sources: a long title is ellipsized inside the header row, after «← Назад»', async () => {
        const h = await startHarness();
        try {
            const long = 'FIXTURE ' + 'Очень длинное название фильма для проверки шапки '.repeat(3);
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: long, autoplay: false, resume: false });
            await h.settle(); await wait(30); await h.settle();
            const row = h.find('src:hdr').frame, title = h.find('src:title'), back = h.find('hdr:back').frame;
            assert.ok(title.frame.x >= back.x + back.w, 'after the back button');
            assert.ok(title.frame.x + title.frame.w <= row.x + row.w, 'inside the row ' + JSON.stringify([row, title.frame]));
            assert.strictEqual(title._lines.length, 1);
            assert.ok(/…$/.test(title._lines[0]), title._lines[0]);
        } finally { await h.stop(); }
    });
});

describe('«← Назад» in the header of nested screens', () => {
    it('on Details, Person, Sources, Files, the editors, Diagnostics and the report; not on sections or the player', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness();
        try {
            const safe = h.host.view.safe;
            const check = (name, args) => {
                const depth = h.host.nav.depth;
                const b = h.find('hdr:back');
                assert.ok(b, 'no back on ' + name);
                assert.ok(b.frame.h >= 88 && b.frame.w >= 88, name + ' touch size ' + JSON.stringify(b.frame));
                assert.ok(b.frame.x >= safe.x && b.frame.y >= safe.y && b.frame.y + b.frame.h <= safe.y + safe.h, name + ' inside the layer');
                assert.ok(b.props.focusable, name + ' focusable');
                h.press('hdr:back');
                assert.strictEqual(h.host.nav.depth, depth - 1, name + ' pops');
            };
            const open = async (name, args) => { h.app.open(name, args); await h.settle(); await wait(20); await h.settle(); check(name, args); await h.settle(); };
            await open('details', { tmdbType: 'movie', tmdbId: 900002 });
            await open('person', { personId: h.fake.catalog.persons[0].personId, name: 'FIXTURE' });
            await open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false });
            await open('files', { files: [{ fileIndex: 1, name: 'FIXTURE.mkv', size: 1, isVideo: true }], title: 'FIXTURE', onPick() {} });
            await open('editParser', { item: null });
            await open('editTs', { item: null });
            await open('diag', {});
            await open('report', {});
            // rail sections and Home: their back is the rail / the HMI
            assert.ok(!h.find('hdr:back'), 'Home');
            for (const id of ['movies', 'search', 'library', 'settings']) {
                h.app.openSection(id); await h.settle();
                assert.ok(!h.find('hdr:back'), id);
            }
            h.app.openSection('home'); await h.settle();
            h.app.open('player', { session: 'FIXTURE', title: 'FIXTURE' }); await h.settle();
            assert.ok(!h.find('hdr:back') && h.find('pl:back'), 'the player keeps its own «Назад» only');
        } finally { await h.stop(); }
    });
});
