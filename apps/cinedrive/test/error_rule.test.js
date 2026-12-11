// SPDX-License-Identifier: MIT
'use strict';
// The error rule (owner, 0.1.6 car report; docs/UI.md «Errors», ADR-0028 revision 2): a KNOWN error shows
// its message; an UNKNOWN one shows «Неизвестная ошибка: <code>» plus «Сообщить разработчику» (parked
// only, Core up with the report command), or a dim line why the button is not offered. Diagnostics never
// drops «Отправить отчёт» silently. FAKE Core (dev/fake_core.js), FAKE timers and park gate; desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness, assertInsideSafe } = require('./harness');
const kit = require('../screen_kit');
const strings = require('../cd_strings');

const wait = ms => new Promise(r => setTimeout(r, ms));
const ru = { t: strings.translator('ru') }, en = { t: strings.translator('en') };

/** Makes Core commands (exact names) reject with err from now on. */
function failing(h, names, err) {
    const call = h.app.core.call.bind(h.app.core);
    h.app.core.call = function (name) {
        if (names.indexOf(name) >= 0) return Promise.reject(Object.assign(new Error('FIXTURE ' + name), err));
        return call.apply(null, arguments);
    };
}

describe('errorInfo: one table, KNOWN vs UNKNOWN', () => {
    const KNOWN = ['auth', 'unreachable', 'timeout', 'tls', 'dns', 'rate_limited', 'not_found', 'expired', 'no_video', 'busy',
        'bad_session', 'source_refused', 'consent_required', 'canceled', 'ECLOSED', 'ETIMEDOUT', 'network', 'source_gone', 'bad_media',
        'unsupported_video_codec', 'unsupported_audio_codec'];
    it('every known code has its own words in RU and EN (never the generic line)', () => {
        [ru, en].forEach(app => KNOWN.forEach(code => {
            const i = kit.errorInfo(app, { code: code });
            assert.strictEqual(i.known, true, code);
            assert.ok(i.text && !/Неизвестная ошибка|Unknown error/.test(i.text) && i.text.indexOf('err.') !== 0, code + ': ' + i.text);
        }));
        ['tmdb', 'parsers', 'torrserver', 'report'].forEach(d => assert.strictEqual(kit.errorInfo(ru, { code: 'not_configured', detail: d }).known, true, d));
        assert.strictEqual(kit.errorInfo(ru, { code: 'not_configured', detail: 'tmdb' }).text, ru.t('err.not_configured.tmdb'));
    });
    it('internal faults, unexpected and unmapped codes are UNKNOWN: «Неизвестная ошибка: <code>»', () => {
        kit.UNKNOWN_CODES.concat(['something_new', 'sources.weird']).forEach(code => {
            const i = kit.errorInfo(ru, { code: code });
            assert.strictEqual(i.known, false, code);
            assert.strictEqual(i.text, 'Неизвестная ошибка: ' + code);
        });
        assert.strictEqual(kit.errorInfo(en, { code: 'internal' }).text, 'Unknown error: internal');
        assert.deepStrictEqual(kit.errorInfo(ru, {}), { code: 'internal', known: false, text: 'Неизвестная ошибка: internal' }, 'no code');
        assert.strictEqual(kit.errorInfo(ru, null).code, 'internal');
        assert.strictEqual(kit.errorInfo(ru, { code: 'a b/<x>' }).code, 'internal', 'an odd code is never shown raw');
        assert.strictEqual(kit.errorText(ru, { code: 'read_only', detail: 'storage' }), 'Неизвестная ошибка: read_only');
    });
    it('upstream: KNOWN only with the remote HTTP status; Core\'s catch-all (an exception, a bad answer) is UNKNOWN', () => {
        [['parser:p1 HTTP 502', true], ['torrserver:t1 HTTP 500', true], ['tmdb HTTP 503', true], ['provider HTTP 500', true],
            ['parser:p1', false], ['torrserver:t1', false], ['tmdb', false], ['images', false],
            ['relay', false], ['player decoder_init', false], ['torrserver', false], ['provider', false], [undefined, false]].forEach(c => {
            assert.strictEqual(kit.errorInfo(ru, { code: 'upstream', detail: c[0] }).known, c[1], String(c[0]));
        });
        assert.strictEqual(kit.errorText(ru, { code: 'upstream', detail: 'parser:p1 HTTP 502' }), 'Сервер ответил ошибкой (HTTP 502)');
    });
    it('Core\'s toIpcError: a TypeError in our own client code is UNKNOWN, a remote HTTP 500 is KNOWN', () => {
        const { toIpcError } = require('../../../packages/core/core_errors');
        const ui = e => kit.errorInfo(ru, { code: e.ipcCode, detail: e.ipcDetail });
        ['torrserver:e1', 'tmdb', 'parser:p1', 'images'].forEach(svc => {
            const i = ui(toIpcError(new TypeError('FIXTURE x is undefined'), svc));
            assert.deepStrictEqual([i.known, i.text], [false, 'Неизвестная ошибка: upstream'], svc);
            assert.strictEqual(ui(toIpcError(Object.assign(new Error('FIXTURE'), { code: 'BAD_JSON' }), svc)).known, false, svc + ' BAD_JSON');
        });
        assert.strictEqual(ui(toIpcError(Object.assign(new Error('FIXTURE'), { code: 'HTTP', status: 500 }), 'torrserver:e1')).known, true);
    });
    it('player_down (CINEDRIVE\'s own player gone or crashed) is UNKNOWN', () => {
        assert.deepStrictEqual(kit.errorInfo(ru, { code: 'player_down' }), { code: 'player_down', known: false, text: 'Неизвестная ошибка: player_down' });
    });
    it('the «why» line names the park gate reason in words, never a raw token', () => {
        const app = r => ({ t: ru.t, drive: { reason: () => r } });
        assert.strictEqual(kit.reportWhyText(app('stale_speed'), 'moving'), 'Отчёт можно отправить только на стоянке: нет свежего сигнала скорости от машины');
        assert.strictEqual(kit.reportWhyText(app('selector_not_p'), 'moving'), 'Отчёт можно отправить только на стоянке: селектор не в положении P');
        ['no_state', 'no_speed_signal', 'no_speed', 'invalid_speed', 'stale_speed', 'moving', 'selector_unknown', 'selector_not_p', 'selector_wait', 'error', 'no_platform'].forEach(r => {
            [ru, en].forEach(l => {
                assert.notStrictEqual(l.t('report.why.gate.' + r), 'report.why.gate.' + r, 'a word for ' + r);
                const s = kit.reportWhyText({ t: l.t, drive: { reason: () => r } }, 'moving');
                assert.ok(s.indexOf(l.t('report.why.gate.' + r)) > 0 && (r === 'moving' || s.indexOf(r) < 0), r + ': ' + s);
            });
        });
        assert.strictEqual(kit.reportWhyText(app('FIXTURE_new'), 'moving'), 'Отчёт разработчику можно отправить только на стоянке', 'an unmapped reason: the plain line');
    });
    it('errorReport: report.preview arguments with a sensible kind, origin and code', () => {
        const a = kit.errorReport(ru, 'details:movie:5', 'catalog.details', { code: 'internal', detail: 'x', cause: 'EPIPE' }, { title: 'FIXTURE' });
        assert.strictEqual(a.kind, 'error');
        assert.strictEqual(a.origin, 'diagnostics', 'a screen the contract does not name');
        assert.strictEqual(a.error.code, 'details.error:internal');
        assert.strictEqual(a.error.screen, 'details');
        assert.strictEqual(a.error.op, 'catalog.details');
        assert.strictEqual(a.error.message, 'Неизвестная ошибка: internal');
        assert.strictEqual(a.error.title, 'FIXTURE');
        assert.strictEqual(kit.errorReport(ru, 'sources', 'x', { code: 'internal' }).origin, 'sources');
    });
});

describe('Diagnostics: «Отправить отчёт» never vanishes silently', () => {
    it('parked, Core up with the report command: the button, inside the 1790x638 layer, in the header row', async () => {
        const h = await startHarness();
        try {
            h.app.open('diag'); await h.settle();
            const b = h.find('diag:report'), safe = h.host.view.safe, head = h.find('diag:head');
            assert.ok(b, 'button there');
            assert.ok(!h.find('diag:report:why'));
            assert.ok(head.children.indexOf(b) >= 0, 'in the header row');
            assert.ok(b.frame.x >= safe.x && b.frame.x + b.frame.w <= safe.x + safe.w && b.frame.y + b.frame.h <= safe.y + safe.h, JSON.stringify([b.frame, safe]));
            assertInsideSafe(h.lines(), safe);
            h.press('diag:report'); await h.settle();
            assert.strictEqual(h.top().id, 'report');
        } finally { await h.stop(); }
    });
    it('the gate does not read parked while the car stands (stale_speed, the likely 0.1.6 car case): the button stays; its press says why, no preview', async () => {
        const h = await startHarness();
        try {
            h.app.open('diag'); await h.settle();
            h.gate.reason = () => 'stale_speed';
            h.gate.set(false); await h.settle();
            const b = h.find('diag:report'), safe = h.host.view.safe;
            assert.ok(b && h.find('diag:head').children.indexOf(b) >= 0, 'the button is always in the header row');
            assert.ok(b.frame.x + b.frame.w <= safe.x + safe.w, JSON.stringify(b.frame));
            assert.strictEqual(h.find('diag:report:why').props.text, 'Отчёт можно отправить только на стоянке: нет свежего сигнала скорости от машины');
            h.press('diag:report'); await h.settle();
            assert.strictEqual(h.top().id, 'diag', 'never a preview while the gate does not read parked (ADR-0028)');
            assert.strictEqual(h.find('toast:label').props.text, 'Отчёт можно отправить только на стоянке: нет свежего сигнала скорости от машины');
            assert.strictEqual(h.app.openReport({ kind: 'manual' }), null, 'openReport still refuses');
            assertInsideSafe(h.lines(), safe);
            h.gate.set(true); await h.settle();
            assert.ok(h.find('diag:report') && !h.find('diag:report:why'));
            h.press('diag:report'); await h.settle();
            assert.strictEqual(h.top().id, 'report', 'parked: the preview');
        } finally { await h.stop(); }
    });
    it('Core down: the button stays, the line says the service does not answer; the \'up\' event alone brings the screen back', async () => {
        const h = await startHarness();
        try {
            h.app.open('diag'); await h.settle();
            h.app.core.state = 'down'; h.app.refreshTop(); await h.settle();
            assert.ok(h.find('diag:report'));
            assert.strictEqual(h.find('diag:report:why').props.text, 'Отчёт сейчас не отправить: служба CINEDRIVE не отвечает');
            h.press('diag:report'); await h.settle();
            assert.strictEqual(h.top().id, 'diag');
            // Core reconnects with the same net state: no refreshTop by hand, only Core's 'up'
            h.app.core.state = 'up'; h.app.core.emit('up'); await h.settle(); await wait(20); await h.settle();
            assert.ok(h.find('diag:report') && !h.find('diag:report:why'), 'the stale «не отвечает» line is gone');
        } finally { await h.stop(); }
    });
});

describe('the error rule on every persistent error surface', () => {
    const UNKNOWN = { code: 'internal' }, KNOWN = { code: 'timeout' };
    async function check(open, cmds, msgKey, reportKey, wantCode) {
        for (const err of [KNOWN, UNKNOWN]) {
            const h = await startHarness();
            try {
                failing(h, cmds, err);
                await open(h); await h.settle(); await wait(20); await h.settle();
                const text = h.find(msgKey);
                assert.ok(text, 'no ' + msgKey);
                if (err === KNOWN) {
                    assert.ok(text.props.text.indexOf(ru.t('err.timeout')) >= 0, text.props.text);
                    assert.ok(!h.find(reportKey) && !h.find(reportKey + ':why'), 'known: no report button ' + reportKey);
                } else {
                    assert.ok(text.props.text.indexOf('Неизвестная ошибка: internal') >= 0, text.props.text);
                    assert.ok(h.find(reportKey), 'unknown: ' + reportKey);
                    h.press(reportKey); await h.settle();
                    assert.strictEqual(h.top().id, 'report');
                    const body = JSON.parse(h.top().model.preview.text);
                    assert.strictEqual(body.status.reportKind, 'error');
                    assert.strictEqual(body.error.code, wantCode);
                }
            } finally { await h.stop(); }
        }
    }
    it('Home: no rows at all (catalog.home)', () => check(async h => { h.app.openSection('home'); h.top().model.rows = []; h.top().load(); }, ['catalog.home'], 'home:msg:text', 'home:msg:report', 'home.error:internal'));
    it('Home: a row (catalog.row) shows its reason; unknown adds the button beside «Повторить»', async () => {
        for (const err of [KNOWN, UNKNOWN]) {
            const h = await startHarness();
            try {
                failing(h, ['catalog.row'], err);
                h.app.rowCache.clear(); h.top().load(); await h.settle(); await wait(20); await h.settle();
                const keys = []; h.host.scene.root.walk(n => { if (/:errText$/.test(n.key || '')) keys.push(n.key); });
                assert.ok(keys.length, 'a failed row');
                const k = keys[0].replace(/:errText$/, '');
                assert.ok(h.find(k + ':retry'));
                if (err === KNOWN) assert.ok(!h.find(k + ':report'), 'known: no button');
                else {
                    assert.strictEqual(h.find(keys[0]).props.text, 'Не удалось загрузить ряд: Неизвестная ошибка: internal');
                    h.press(k + ':report'); await h.settle();
                    assert.strictEqual(JSON.parse(h.top().model.preview.text).error.code, 'row.error:internal');
                }
            } finally { await h.stop(); }
        }
    });
    it('Browse (catalog.discover)', () => check(async h => h.app.openSection('movies'), ['catalog.discover'], 'browse:msg:text', 'browse:msg:report', 'browse.error:internal'));
    it('Library (library.*.list)', () => check(async h => h.app.openSection('library'), ['library.continue.list'], 'lib:msg:text', 'lib:msg:report', 'library.error:internal'));
    it('Details (catalog.details)', () => check(async h => h.app.open('details', { tmdbType: 'movie', tmdbId: 900002, card: { title: 'FIXTURE' } }), ['catalog.details'], 'det:msg:text', 'det:msg:report', 'details.error:internal'));
    it('Person (catalog.person)', () => check(async h => h.app.open('person', { personId: h.fake.catalog.persons[0].personId, name: 'FIXTURE' }), ['catalog.person'], 'person:msg:text', 'person:msg:report', 'person.error:internal'));
    it('Sources: a search that cannot start; a start that fails (known: note only; unknown: note + button)', async () => {
        const h = await startHarness();
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', autoplay: false, resume: false });
            await h.settle(); await wait(30); await h.settle();
            const s = h.top();
            s.model.status = 'error'; s.model.error = { code: 'not_configured', detail: 'parsers' }; h.host.refresh(s); await h.settle();
            assert.ok(/Нет парсеров/.test(h.find('src:status').props.text) && !h.find('src:report'), 'known: no button');
            s.model.error = { code: 'internal' }; h.host.refresh(s); await h.settle();
            assert.ok(h.find('src:report'));
            assert.strictEqual(s.reportFailure().code, 'sources.findFailed:internal');
            s.find(); await h.settle(); await wait(30); await h.settle();
            failing(h, ['playback.prepare'], { code: 'no_video' });
            s.play(Array.from(s.model.byId.values())[0]); await h.settle(); await wait(20); await h.settle();
            assert.ok(/В раздаче нет видеофайлов/.test(s.model.note) && !h.find('src:report'), 'known start failure: the note alone');
        } finally { await h.stop(); }
    });
    it('a toast-only UNKNOWN error is kept for Diagnostics, whose «Отправить отчёт» carries it', async () => {
        const h = await startHarness();
        try {
            const SM = require('../settings_model');
            failing(h, ['settings.set'], { code: 'bad_args', detail: 'player.fullScreen: FIXTURE' });
            await SM.save(h.app, { 'player.fullScreen': false }); await h.settle();
            assert.ok(/Неизвестная ошибка: bad_args.*Настройки → Диагностика/.test(h.find('toast:label').props.text), h.find('toast:label').props.text);
            assert.strictEqual(h.app.lastError.code, 'toast:bad_args');
            assert.strictEqual(h.app.lastError.op, 'settings.set');
            h.app.open('diag'); await h.settle();
            assert.ok(h.top().lines().some(l => l[0] === 'diag.lastError' && /Неизвестная ошибка: bad_args/.test(l[1])), 'Diagnostics shows it');
            h.press('diag:report'); await h.settle();
            const body = JSON.parse(h.top().model.preview.text);
            assert.strictEqual(body.status.reportKind, 'manual');
            assert.strictEqual(body.error.code, 'toast:bad_args');
        } finally { await h.stop(); }
    });
    it('Sources: a provider chip with an UNKNOWN error (too_large) gets «Сообщить разработчику» in the head row; a KNOWN one does not', async () => {
        const h = await startHarness();
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', autoplay: false, resume: false });
            await h.settle(); await wait(30); await h.settle();
            const s = h.top(), prov = s.model.providers[0];
            assert.ok(prov, 'a FAKE provider');
            s.model.providers = [Object.assign({}, prov, { status: 'error', error: 'auth' })]; h.host.refresh(s); await h.settle();
            assert.ok(!h.find('src:report') && !h.find('src:report:why'), 'known: the chip alone');
            s.model.providers = [Object.assign({}, prov, { status: 'error', error: 'too_large' })]; h.host.refresh(s); await h.settle();
            assert.ok(h.find('src:report'), 'unknown provider error: the button');
            const f = s.reportFailure();
            assert.strictEqual(f.code, 'sources.providerFailed:too_large');
            assert.strictEqual(f.op, 'sources.find');
            assert.ok(/Неизвестная ошибка: too_large/.test(f.message));
            h.press('src:report'); await h.settle();
            assert.strictEqual(JSON.parse(h.top().model.preview.text).error.code, 'sources.providerFailed:too_large');
        } finally { await h.stop(); }
    });
    it('Home hero: an UNKNOWN catalog error while the gate does not read parked shows why, not a silent gap', async () => {
        const h = await startHarness();
        try {
            failing(h, ['catalog.row'], { code: 'internal' });
            h.top().model.hero = null; h.app.rowCache.clear(); h.top().load(); await h.settle(); await wait(20); await h.settle();
            assert.ok(h.find('hero:none'), 'the hero shows the catalogue failure');
            assert.ok(h.find('hero:report'), 'parked: the button');
            h.gate.reason = () => 'selector_unknown';
            h.gate.set(false); await h.settle();
            assert.ok(!h.find('hero:report'));
            assert.strictEqual(h.find('hero:report:why').props.text, 'Отчёт можно отправить только на стоянке: положение селектора неизвестно');
            assertInsideSafe(h.lines(), h.host.view.safe);
        } finally { await h.stop(); }
    });
    it('a sent report drops the toast-only error it carried; an old one (30 min) is not shown or attached', async () => {
        const h = await startHarness();
        try {
            const SM = require('../settings_model');
            failing(h, ['settings.set'], { code: 'bad_args', detail: 'player.fullScreen: FIXTURE' });
            await SM.save(h.app, { 'player.fullScreen': false }); await h.settle();
            assert.ok(h.app.lastError);
            h.app.open('diag'); await h.settle();
            assert.ok(h.top().lines().some(l => l[0] === 'diag.lastError' && /0 мин назад/.test(l[1])), 'its age');
            h.press('diag:report'); await h.settle();
            h.top().send(); await h.settle(); await wait(20); await h.settle();
            assert.ok(['sent', 'queued'].indexOf(h.top().model.phase) >= 0, h.top().model.phase);
            assert.strictEqual(h.app.lastError, null, 'sent: not attached to the next report');
            await SM.save(h.app, { 'player.fullScreen': false }); await h.settle();
            h.app.lastError.at = Date.now() - kit.LAST_ERROR_MS - 1000;
            assert.strictEqual(kit.lastError(h.app), null, 'stale');
            assert.strictEqual(h.app.lastError, null);
        } finally { await h.stop(); }
    });
    it('a long unknown-error toast stays inside the safe area (two lines at most)', async () => {
        const h = await startHarness();
        try {
            const SM = require('../settings_model');
            failing(h, ['settings.set'], { code: 'bad_args', detail: 'playback.drivingModeConsentVersion: FIXTURE ' + 'x'.repeat(120) });
            await SM.save(h.app, { 'playback.drivingModeConsentVersion': 1 }); await h.settle();
            const lbl = h.find('toast:label'), pill = h.find('toast'), safe = h.host.view.safe;
            assert.ok(/Настройки → Диагностика/.test(lbl.props.text));
            assert.ok(pill.frame.x >= safe.x && pill.frame.x + pill.frame.w <= safe.x + safe.w, JSON.stringify([pill.frame, safe]));
            assert.ok(lbl._lines.length <= 2);
            assertInsideSafe(h.lines(), safe);
        } finally { await h.stop(); }
    });
    it('the player keeps the error detail of a failed open: upstream with an HTTP status is KNOWN, not_configured names TorrServer', async () => {
        for (const c of [[{ code: 'upstream', detail: 'torrserver:FIXTURE HTTP 500' }, true, /Сервер ответил ошибкой \(HTTP 500\)/], [{ code: 'not_configured', detail: 'torrserver' }, true, null], [{ code: 'upstream', detail: 'torrserver:FIXTURE' }, false, /Неизвестная ошибка: upstream/]]) {
            const h = await startHarness();
            try {
                // the open fails (screen_player fail()) with an error object as Core / the player link give it
                h.app.player.ensure = () => Promise.reject(Object.assign(new Error('FIXTURE'), c[0]));
                h.app.open('player', { session: 'FIXTURE-session', startMs: 0, item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', sourceId: 'x' });
                await h.settle(); await wait(30); await h.settle();
                const p = h.top();
                assert.strictEqual(p.model.error.code, c[0].code);
                assert.strictEqual(p.model.error.detail, c[0].detail);
                assert.strictEqual(kit.errorInfo(ru, p.model.error).known, c[1], JSON.stringify(c[0]));
                if (c[2]) assert.ok(c[2].test(h.find('pl:status').props.text), h.find('pl:status').props.text);
                assert.strictEqual(!!h.find('pl:report'), !c[1]);
                assert.strictEqual(p.reportArgs().error.detail, c[0].detail);
            } finally { await h.stop(); }
        }
    });
    it('player: an UNKNOWN error while the gate does not read parked says why in the status line', async () => {
        const h = await startHarness();
        try {
            h.app.open('player', { session: 'FIXTURE-session', startMs: 0, item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', sourceId: 'x' });
            await h.settle(); await wait(30); await h.settle();
            const p = h.top();
            p.model.error = { code: 'decoder_init' }; h.host.refresh(p); await h.settle();
            assert.ok(h.find('pl:report'));
            h.gate.reason = () => 'no_speed_signal';
            h.gate.set(false); await h.settle();
            assert.ok(!h.find('pl:report'));
            assert.ok(/нет сигнала скорости от машины/.test(h.find('pl:status').props.text), h.find('pl:status').props.text);
            assertInsideSafe(h.lines(), h.host.view.safe);
        } finally { await h.stop(); }
    });
    it('a KNOWN toast-only error is not kept', async () => {
        const h = await startHarness();
        try {
            const SM = require('../settings_model');
            failing(h, ['settings.set'], { code: 'ECLOSED' });
            await SM.save(h.app, { 'player.fullScreen': false }); await h.settle();
            assert.strictEqual(h.find('toast:label').props.text, 'Не сохранено: Нет связи со службой');
            assert.ok(!h.app.lastError);
        } finally { await h.stop(); }
    });
    it('the host error frame: no raw exception text; «Сообщить разработчику» beside «Назад» opens a report with the screen', async () => {
        const h = await startHarness();
        try {
            h.host.push({ id: 'bad', build() { throw new Error('FIXTURE boom apikey=FIXTURE_SECRET'); } }); await h.settle();
            const text = h.find('ui:err:bad:text').props.text;
            assert.strictEqual(text, 'Неизвестная ошибка: экран не открылся (ui_build)');
            assert.ok(text.indexOf('FIXTURE_SECRET') < 0);
            h.press('ui:err:bad:report'); await h.settle();
            const body = JSON.parse(h.top().model.preview.text);
            assert.strictEqual(body.error.code, 'ui.screenError:ui_build');
            assert.strictEqual(body.error.screen, 'bad');
            assert.ok(JSON.stringify(body).indexOf('FIXTURE_SECRET') < 0, 'Core redacted the key in the detail');
            h.host.back('t'); await h.settle();
            h.gate.set(false); h.host.refresh(h.top()); await h.settle();
            assert.ok(!h.find('ui:err:bad:report') && h.find('ui:err:bad:report:why'), 'moving: the reason, no button');
        } finally { await h.stop(); }
    });
});
