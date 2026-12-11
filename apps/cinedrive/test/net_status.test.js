// SPDX-License-Identifier: MIT
'use strict';
// Network failures as the user sees them (contract API 1.1, ADR-0027; first car test of 0.1.1: TMDB and a
// parser showed only «Сервер недоступен»): settings.test lines with the real cause, the banner that claims
// saved data only when Core served some, Diagnostics with the name resolution / clock / runtime lines and
// the «Проверить связь с TMDB» button, the editors' first focus and visible buttons, the disabled look,
// the drawn radio mark, the Settings title. FAKE Core (dev/fake_core.js --net-fault), FIXTURE data only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const strings = require('../cd_strings');
const SM = require('../settings_model');
const kit = require('../screen_kit');
const diag = require('../screen_diag');
const { startHarness, assertInsideSafe } = require('./harness');

const fakeApp = lang => ({ t: strings.translator(lang || 'ru') });
const inside = (f, safe) => f.x >= safe.x - 0.5 && f.y >= safe.y - 0.5 && f.x + f.w <= safe.x + safe.w + 0.5 && f.y + f.h <= safe.y + safe.h + 0.5;

describe('settings.test result line (contract 1.1 causes)', () => {
    const ru = fakeApp('ru'), en = fakeApp('en');
    it('dns: names DNS and the code', () => {
        const r = SM.testResult(ru, { kind: 'parser', status: 'dns', cause: 'ENOTFOUND', detail: 'ENOTFOUND' });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.text, 'Проверка: Не найден адрес сервера (DNS) · код ENOTFOUND');
        assert.strictEqual(SM.testText(en, { status: 'dns', cause: 'EAI_AGAIN' }), 'Test: Cannot resolve server name (DNS) · code EAI_AGAIN');
    });
    it('unreachable: the cause picks the words (refused, reset, no route)', () => {
        assert.strictEqual(SM.testText(ru, { status: 'unreachable', cause: 'ECONNREFUSED', detail: 'ECONNREFUSED' }), 'Проверка: Соединение отклонено · код ECONNREFUSED');
        assert.ok(/Нет маршрута до сервера · код EHOSTUNREACH/.test(SM.testText(ru, { status: 'unreachable', cause: 'EHOSTUNREACH' })));
        assert.ok(/^Test: Connection reset · code ECONNRESET$/.test(SM.testText(en, { status: 'unreachable', cause: 'ECONNRESET' })));
    });
    it('tls: certificate words; a clock problem asks to check the date and time', () => {
        assert.strictEqual(SM.testText(ru, { status: 'tls', cause: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }), 'Проверка: Ошибка сертификата (TLS) · код UNABLE_TO_VERIFY_LEAF_SIGNATURE');
        const t = SM.testText(ru, { status: 'tls', cause: 'CERT_NOT_YET_VALID', clockSuspect: true });
        assert.strictEqual(t, 'Проверка: Сертификат ещё не действует (TLS) · код CERT_NOT_YET_VALID · проверьте дату и время в машине');
        assert.ok(/check the car's date and time$/.test(SM.testText(en, { status: 'tls', cause: 'CERT_HAS_EXPIRED', clockSuspect: true })));
    });
    it('a 1.0 Core (no cause): the plain status text, as before', () => {
        assert.strictEqual(SM.testText(ru, { status: 'unreachable' }), 'Проверка: Сервер недоступен');
        assert.strictEqual(SM.testText(ru, { status: 'ok', latencyMs: 12, version: 'MatriX.FAKE' }), 'Работает (12 мс) · MatriX.FAKE');
        assert.ok(/^Проверка: Неизвестная ошибка: something_new$/.test(SM.testText(ru, { status: 'something_new' })), 'unknown status');
        assert.strictEqual(SM.testResult(ru, { status: 'something_new' }).known, false, 'an unknown status is an UNKNOWN error');
        assert.strictEqual(SM.testResult(ru, { status: 'unreachable' }).known, true);
    });
    it('specific details are translated; a detail that could carry a URL, key or body is never shown', () => {
        assert.strictEqual(SM.testText(ru, { status: 'bad_response', detail: 'not TorrServer MatriX' }), 'Проверка: неожиданный ответ · это не TorrServer MatriX');
        assert.strictEqual(SM.testText(ru, { status: 'bad_response', detail: 'HTTP 502' }), 'Проверка: неожиданный ответ · HTTP 502');
        ['http://h.invalid/x', 'apikey=FIXTURE', '{"a":1}', 'a@b.invalid'].forEach(d => assert.strictEqual(SM.testText(ru, { status: 'bad_response', detail: d }), 'Проверка: неожиданный ответ', d));
        assert.strictEqual(SM.testText(ru, { status: 'dns', cause: 'http://x' }), 'Проверка: Не найден адрес сервера (DNS)', 'a cause outside ^[A-Z0-9_]+$ is dropped');
    });
    it('a reply error with the new code dns has words, not «Ошибка: dns»', () => {
        assert.strictEqual(kit.errorText(ru, { code: 'dns', detail: 'tmdb' }), 'Не удаётся найти сервер (DNS)');
        assert.strictEqual(kit.errorText(en, { code: 'dns' }), 'Cannot resolve server name (DNS)');
        assert.strictEqual(kit.errorText(en, { code: 'tls' }), 'TLS error (certificate)');
    });
});

describe('banner text from net.state (contract 1.1)', () => {
    const ru = fakeApp('ru'), en = fakeApp('en');
    it('saved data only when Core served cached answers', () => {
        assert.strictEqual(kit.netBannerText(ru, { state: 'offline', tmdb: 'offline', cached: true, reason: 'dns' }), 'Нет связи: показаны сохранённые данные');
        assert.strictEqual(kit.netBannerText(ru, { state: 'offline', tmdb: 'offline', cached: false, reason: 'dns', cause: 'ENOTFOUND' }), 'Нет связи с TMDB (DNS)');
        assert.strictEqual(kit.netBannerText(ru, { state: 'offline', tmdb: 'offline' }), 'Нет связи с TMDB', 'a 1.0 Core: no claim about saved data');
        assert.strictEqual(kit.netBannerText(en, { state: 'offline', cached: false, reason: 'unreachable' }), 'No connection to TMDB (server unreachable)');
        assert.strictEqual(kit.netBannerText(en, { state: 'offline', cached: true }), 'Offline: showing saved data');
    });
    it('degraded, ok, unknown; the clock hint', () => {
        assert.strictEqual(kit.netBannerText(ru, { state: 'degraded', reason: 'timeout' }), 'TMDB отвечает с перебоями');
        assert.strictEqual(kit.netBannerText(ru, { state: 'ok', cached: false }), '');
        assert.strictEqual(kit.netBannerText(ru, { state: 'unknown' }), '');
        assert.strictEqual(kit.netBannerText(ru, { state: 'offline', cached: false, reason: 'tls', clockSuspect: true }), 'Нет связи с TMDB (TLS) · Проверьте дату и время на машине');
    });
});

describe('net faults on the FAKE Core (UI end to end)', () => {
    it('dns: the banner says «Нет связи с TMDB (DNS)», a parser test shows the cause on its own line inside the box', async () => {
        const h = await startHarness({ netFault: 'dns' });
        try {
            assert.strictEqual(h.find('banner:text').props.text, 'Нет связи с TMDB (DNS)');
            assert.strictEqual(h.find('banner').props.visible, true);
            assert.strictEqual(h.find('row:trending_week:errText').props.text, 'Не удалось загрузить ряд: Не удаётся найти сервер (DNS)');
            h.app.openSection('settings'); await h.settle();
            h.press('set:cat:parsers'); await h.settle();
            h.press('set:testbtn:parser:fake-jackett'); await h.settle();
            const res = h.find('set:testres:parser:fake-jackett');
            assert.ok(res, 'result line');
            assert.strictEqual(res.props.text, 'Проверка: Не найден адрес сервера (DNS) · код ENOTFOUND');
            assert.strictEqual(res.props.color, h.host.theme.colors.warning);
            h.clk.advance(1);
            const box = h.find('set:p0').frame, f = res.frame;
            assert.ok(f.x >= box.x && f.x + f.w <= box.x + box.w, 'inside the parser box: ' + JSON.stringify(f) + ' in ' + JSON.stringify(box));
            assert.ok(f.y >= h.find('set:p0:btns').frame.y + h.find('set:p0:btns').frame.h, 'below the buttons');
            assertInsideSafe(h.lines(), h.host.view.safe);
            // Settings → Сеть names the reason, the code and the uplink hint
            h.press('set:cat:network'); await h.settle();
            assert.ok(/Нет связи с TMDB \(DNS\) · код ENOTFOUND · Нет интернета от mgu-uplink/.test(h.find('set:net:why').props.text), h.find('set:net:why').props.text);
            // TorrServer (an IP address in practice) still works
            h.press('set:cat:torrserver'); await h.settle();
            h.press('set:testbtn:torrserver:fake-ts'); await h.settle();
            assert.ok(/^Работает/.test(h.find('set:testres:torrserver:fake-ts').props.text));
            assert.strictEqual(h.find('set:testres:torrserver:fake-ts').props.color, h.host.theme.colors.success);
        } finally { await h.stop(); }
    });
    it('cached: the banner says saved data are shown', async () => {
        const h = await startHarness({ netFault: 'cached' });
        try {
            assert.strictEqual(h.find('banner:text').props.text, 'Нет связи: показаны сохранённые данные');
        } finally { await h.stop(); }
    });
    it('a net.state change of cached / reason only (same state) redraws the banner', async () => {
        const h = await startHarness({ netFault: 'dns' });
        try {
            h.fake.setNet('offline', 'offline', { cached: true, reason: 'dns', cause: 'ENOTFOUND' }); await h.settle();
            assert.strictEqual(h.find('banner:text').props.text, 'Нет связи: показаны сохранённые данные');
            h.fake.setNet('ok', 'ok', { cached: false }); await h.settle();
            assert.strictEqual(h.find('banner').props.visible, false);
        } finally { await h.stop(); }
    });
    it('English: banner and test line', async () => {
        const h = await startHarness({ netFault: 'refused' });
        try {
            h.app.openSection('settings'); await h.settle();
            h.press('set:lang'); await h.settle();
            assert.strictEqual(h.app.lang, 'en');
            assert.strictEqual(h.find('banner:text').props.text, 'No connection to TMDB (server unreachable)');
            h.press('set:cat:tmdb'); await h.settle();
            h.press('set:testbtn:tmdb:'); await h.settle();
            assert.strictEqual(h.find('set:testres:tmdb:').props.text, 'Test: Connection refused · code ECONNREFUSED');
        } finally { await h.stop(); }
    });
    it('while moving «Проверить» runs for passengers (mode 3 armed) and is refused in «Пауза» (ADR-0020 rev 4)', async () => {
        const h = await startHarness({ netFault: 'tls' });
        try {
            await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' });
            h.app.open('settings', { cat: 'parsers' }); await h.settle();
            h.gate.set(false); await h.settle();
            h.press('set:testbtn:parser:fake-jacred'); await h.settle();
            assert.strictEqual(h.find('set:testres:parser:fake-jacred').props.text, 'Проверка: Ошибка сертификата (TLS) · код UNABLE_TO_VERIFY_LEAF_SIGNATURE');
            await h.app.driveOff({ 'playback.drivingMode': 'pause' }); await h.settle();
            delete h.top().model.tests['parser:fake-jacred']; h.host.refresh(h.top());
            h.press('set:testbtn:parser:fake-jacred'); await h.settle();
            assert.ok(!h.find('set:testres:parser:fake-jacred'), 'no test in motion');
            const before = JSON.stringify(h.fake.settings.parsers);
            h.press('set:p1:up'); await h.settle();
            assert.strictEqual(JSON.stringify(h.fake.settings.parsers), before, 'no reorder while moving');
        } finally { await h.stop(); }
    });
});

describe('Diagnostics: network lines and «Проверить связь с TMDB»', () => {
    it('clock fault: Core clock behind, runtime, last error with its cause; the test names the TLS cause and the clock', async () => {
        const h = await startHarness({ netFault: 'clock', clock: () => 1700000000000 });
        try {
            h.app.open('diag'); await h.settle();
            const text = h.top().lines().map(l => l[1]).join('\n');
            assert.ok(/Связь: нет · TMDB: нет · TLS CERT_NOT_YET_VALID/.test(text), text);
            assert.ok(/Имена: системный DNS · Lease: Нет/.test(text), text);
            assert.ok(/Часы Core: 2023-11-14 22:13:20 UTC \(отстают\) · сборка не раньше 2026-12-06 · Проверьте дату и время на машине/.test(text), text);
            assert.ok(/Node v\d+\.\d+\.\d+, OpenSSL /.test(text), text);
            assert.ok(/tmdb: TLS CERT_NOT_YET_VALID 22:13:20/.test(text), text);   // same day as Core's clock: time only
            assert.ok(!/https?:|\.invalid/.test(text), 'no URLs or hosts');
            h.press('diag:nettest'); await h.settle();
            const r = h.find('diag:netres').props.text;
            assert.ok(/^DNS: OK \(system, 4 адр\., \d+ мс\) · HTTPS: ошибка CERT_NOT_YET_VALID \(\d+ мс\) TLS · Проверьте дату и время на машине$/.test(r), r);
            h.clk.advance(1);
            assertInsideSafe(h.lines(), h.host.view.safe);
            // readable without scrolling: every line is inside the layer
            const safe = h.host.view.safe;
            h.top().lines().forEach((l, i) => { const n = h.find('diag:l' + i); assert.ok(n && inside(n.frame, safe), 'line ' + i + ' ' + l[1] + ' ' + JSON.stringify(n && n.frame)); });
        } finally { await h.stop(); }
    });
    it('worst case (lease, DNS error, clock behind, an error per service with okAt): every line inside the layer, RU and EN', async () => {
        const h = await startHarness({ clock: () => 1700000000000 });
        try {
            const call = h.app.call;
            const t = 1700000000000;
            h.app.call = (n, a, o) => (n !== 'diag.status' ? call(n, a, o) : call(n, a, o).then(s => {
                s.net = { state: 'offline', tmdb: 'offline', cached: false, reason: 'unreachable', cause: 'ECONNREFUSED', clockSuspect: true,
                    lease: true, dnsServers: 2, dnsSource: 'lease', leaseUpdated: '2026-12-06T10:00:00.000Z', dnsError: { cause: 'ESERVFAIL', at: t },
                    errors: { tmdb: { kind: 'unreachable', cause: 'ECONNREFUSED', at: t, okAt: t + 5000 }, images: { kind: 'dns', cause: 'ENOTFOUND', at: t, okAt: t + 6000 },
                        parser: { kind: 'tls', cause: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', at: t, okAt: t + 7000 }, torrserver: { kind: 'unreachable', cause: 'EHOSTUNREACH', at: t, okAt: t + 8000 } },
                    clock: '2023-11-14T22:13:20.000Z', clockBehind: true, buildFloor: '2026-12-06' };
                return s;
            }));
            const safe = h.host.view.safe;
            for (const lang of ['ru', 'en']) {
                h.app.setLanguage(lang);
                h.app.open('diag'); await h.settle();
                h.press('diag:nettest'); await h.settle();
                h.clk.advance(1);
                const lines = h.top().lines();
                assert.ok(lines.length >= 17, lang + ': all worst-case lines are listed (' + lines.length + ')');
                lines.forEach((l, i) => { const n = h.find('diag:l' + i); assert.ok(n && inside(n.frame, safe), lang + ' line ' + i + ' ' + l[1] + ' ' + JSON.stringify(n && n.frame)); });
                assert.ok(inside(h.find('diag:netres').frame, safe));
                const text = lines.map(l => l[1]).join('\n');
                assert.ok(/torrserver: .*EHOSTUNREACH/.test(text), text);
                assert.ok(lang !== 'ru' || /Lease: обновлён 12-06 10:00:00 UTC/.test(text), text);
                h.host.nav.pop(); h.clk.advance(1);
            }
        } finally { await h.stop(); }
    });
    it('no fault: DNS OK and HTTPS OK 401', async () => {
        const h = await startHarness({});
        try {
            h.app.open('diag'); await h.settle();
            h.press('diag:nettest'); await h.settle();
            const r = h.find('diag:netres');
            assert.ok(/^DNS: OK \(system, 4 адр\., \d+ мс\) · HTTPS: OK 401 \(\d+ мс\)$/.test(r.props.text), r.props.text);
            assert.strictEqual(r.props.color, h.host.theme.colors.success);
            assert.ok(/ошибок связи нет/.test(h.top().lines().map(l => l[1]).join('\n')));
        } finally { await h.stop(); }
    });
    it('dns fault: the DNS failure, HTTPS not tried, the uplink hint', () => {
        const r = diag.netTestText(fakeApp('ru'), { target: 'tmdb', dns: { ok: false, ms: 5, source: 'lease', addresses: 0, cause: 'ETIMEOUT' }, https: { ok: false, ms: 0 } });
        assert.strictEqual(r.text, 'DNS: ошибка ETIMEOUT (lease, 5 мс) · HTTPS: не проверялся · Нет интернета от mgu-uplink или DNS не отвечает');
        assert.strictEqual(r.ok, false);
        const e = diag.netTestText(fakeApp('en'), { target: 'tmdb', dns: { ok: true, ms: 3, source: 'lease', addresses: 2 }, https: { ok: true, ms: 80, status: 401 } });
        assert.strictEqual(e.text, 'DNS: OK (lease, 2 addr., 3 ms) · HTTPS: OK 401 (80 ms)');
    });
    it('lease lines: names via mgu-uplink with the server count, the lease time, a DNS error', () => {
        const l = diag.netLines(fakeApp('ru'), { net: { state: 'ok', tmdb: 'ok', cached: false, lease: true, dnsServers: 2, dnsSource: 'lease', leaseUpdated: '2026-12-06T10:00:00Z', dnsError: { cause: 'ESERVFAIL', at: 1700000000000 }, errors: {}, clock: '2026-12-06T10:00:01.000Z', clockBehind: false, buildFloor: '2026-12-06' } });
        assert.deepStrictEqual(l, [
            'Связь: есть · TMDB: есть',
            'Имена: через mgu-uplink (2 DNS) · Lease: обновлён 12-06 10:00:00 UTC',
            'ошибка DNS: ESERVFAIL, 11-14 22:13:20 UTC',
            'Часы Core: 2026-12-06 10:00:01 UTC',
            'Последние ошибки: ошибок связи нет'
        ]);
        assert.deepStrictEqual(diag.netLines(fakeApp('ru'), { net: { state: 'ok', tmdb: 'ok' } }), ['Связь: есть · TMDB: есть'], 'a 1.0 Core');
        // the build date is named only when the clock is behind it; errors of another day keep the date
        const e = diag.errorLines(fakeApp('ru'), { net: { clock: '2026-12-06T10:00:01.000Z', errors: {
            tmdb: { kind: 'unreachable', cause: 'ECONNREFUSED', at: Date.parse('2026-12-06T09:00:00Z'), okAt: Date.parse('2026-12-06T09:00:05Z') },
            parser: { kind: 'dns', cause: 'ENOTFOUND', at: Date.parse('2026-12-05T23:59:00Z') }, images: { kind: 'unreachable', at: Date.parse('2026-12-06T09:30:00Z') } } } });
        assert.deepStrictEqual(e.map(x => x.text), ['tmdb: ECONNREFUSED 09:00:00 · снова OK 09:00:05', 'images: сервер недоступен 09:30:00', 'parser: DNS ENOTFOUND 12-05 23:59:00 UTC']);
        assert.strictEqual(diag.leaseText('not a date'), 'not a date');
    });
    it('a 1.0 Core without diag.net: a plain note, no crash', async () => {
        const h = await startHarness({});
        try {
            h.app.open('diag'); await h.settle();
            const call = h.app.call;
            h.app.call = (n, a, o) => (n === 'diag.net' ? Promise.reject(Object.assign(new Error('unknown_cmd'), { code: 'unknown_cmd' })) : call(n, a, o));
            h.press('diag:nettest'); await h.settle();
            assert.ok(/не поддерживает проверку связи/.test(h.find('diag:netres').props.text));
        } finally { await h.stop(); }
    });
});

describe('editors, disabled buttons, radio marks, Settings title (design review)', () => {
    it('parser editor: focus on the first field; Сохранить / Удалить / Отмена fully inside the 638 px layer (also while moving)', async () => {
        const h = await startHarness({});
        try {
            const safe = h.host.view.safe;
            h.app.open('editParser', { item: h.app.settings.parsers[0] }); await h.settle();
            assert.strictEqual(h.host.focus.currentKey, 'ed:type');
            ['ed:save', 'ed:delete', 'ed:cancel', 'ed:type', 'ed:name', 'ed:url', 'ed:secret', 'ed:enabled'].forEach(k => assert.ok(inside(h.find(k).frame, safe), k + ' ' + JSON.stringify(h.find(k).frame)));
            assertInsideSafe(h.lines(), safe);
            h.gate.set(false); await h.settle();
            assert.ok(h.find('ed:moving'));
            ['ed:save', 'ed:delete', 'ed:cancel'].forEach(k => assert.ok(inside(h.find(k).frame, safe), 'moving: ' + k));
        } finally { await h.stop(); }
    });
    it('TorrServer editor and a new parser: focus on the first field, not the rail', async () => {
        const h = await startHarness({});
        try {
            h.app.open('editTs', { item: h.app.settings.torrservers[0] }); await h.settle();
            assert.strictEqual(h.host.focus.currentKey, 'ed:name');
            h.host.nav.pop(); h.clk.advance(1);
            h.app.open('editParser', { item: null }); await h.settle();
            assert.strictEqual(h.host.focus.currentKey, 'ed:type');
            assert.ok(!h.find('ed:delete'), 'no delete for a new entry');
        } finally { await h.stop(); }
    });
    it('a disabled button looks disabled (no fill, outline, disabled label) and an enabled one does not', async () => {
        const h = await startHarness({});
        try {
            const c = h.host.theme.colors;
            h.app.open('settings', { cat: 'parsers' }); await h.settle();
            const up0 = h.find('set:p0:up'), up1 = h.find('set:p1:up');
            assert.strictEqual(up0.props.disabled, true);
            assert.strictEqual(up0.props.background, c.transparent);
            assert.strictEqual(h.find('set:p0:up:label').props.color, c.textDisabled);
            assert.ok(up0.props.border && up0.props.border.width > 0);
            assert.strictEqual(up1.props.background, c.surfaceHigh);
            assert.strictEqual(h.find('set:p1:up:label').props.color, c.text);
        } finally { await h.stop(); }
    });
    it('driving mode: drawn radio marks (ring, dot only on the chosen one); no «○» glyph', async () => {
        const h = await startHarness({});
        try {
            h.app.open('settings', { cat: 'player' }); await h.settle();
            ['pause', 'audioOnly', 'videoForPassengers'].forEach(x => {
                assert.ok(h.find('set:drive:' + x + ':radio'), x);
                assert.strictEqual(!!h.find('set:drive:' + x + ':radio:dot'), x === 'pause', x + ' dot');
                assert.ok(!/[○●]/.test(h.find('set:drive:' + x + ':l').props.text));
            });
        } finally { await h.stop(); }
    });
    it('the Settings title stays inside the layer when the last category is focused; the selected category has the selection fill', async () => {
        const h = await startHarness({});
        try {
            const safe = h.host.view.safe;
            h.app.openSection('settings'); await h.settle();
            h.press('set:cat:about'); await h.settle();
            h.host.focus.focus('set:cat:about'); h.clk.advance(1);
            assert.ok(inside(h.find('set:title').frame, safe), JSON.stringify(h.find('set:title').frame));
            assert.ok(inside(h.find('set:cat:about').frame, safe));
            assert.strictEqual(h.find('set:cat:about').props.background, kit.SELECTED.fill);
            assert.ok(!h.find('set:cat:profile').props.background);
        } finally { await h.stop(); }
    });
});
