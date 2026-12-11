// SPDX-License-Identifier: MIT
'use strict';
// The car's media display tag (car_media_tag.js, always on since 0.1.7): the ID3v2.3 layout the player checks
// (native/player/src/id3tag.c), the poster rules, and that session.open carries it whenever the player has the cap,
// whatever the legacy setting player.carInfo says. FAKE image transport and FAKE player-ctl, FIXTURE data only.
const assert = require('assert'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('../../providers/test/lib/node_http_adapter');
const { createCarMediaTag, buildId3, displayTitle, TAG_MAX, POSTER_MAX } = require('../car_media_tag');
const { createPlayback } = require('../core_playback');
const P = require('../../player_client/player_schemas');

const HASH = '2222222222222222222222222222222222222222';
const jpeg = n => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(Math.max(0, n - 4), 0x46), Buffer.from([0xff, 0xd9])]);

/** {frames: {id: body}, size, version} of an ID3v2.3 tag, checked the way the player checks it. */
function parse(b) {
    assert.strictEqual(b.toString('latin1', 0, 3), 'ID3');
    assert.deepStrictEqual([b[3], b[4], b[5]], [3, 0, 0], 'v2.3.0, no flags');
    [6, 7, 8, 9].forEach(i => assert.ok(b[i] < 128, 'synchsafe size'));
    const size = b[6] << 21 | b[7] << 14 | b[8] << 7 | b[9];
    assert.strictEqual(size + 10, b.length, 'the size is the rest');
    const frames = {};
    let at = 10;
    while (at < b.length) {
        const id = b.toString('latin1', at, at + 4), n = b.readUInt32BE(at + 4);
        assert.ok(/^[A-Z0-9]{4}$/.test(id) && n > 0 && at + 10 + n <= b.length, 'whole frames');
        frames[id] = b.slice(at + 10, at + 10 + n);
        at += 10 + n;
    }
    assert.ok(!frames.TPE1, 'TPE1 is the player\'s');
    return frames;
}
const utf16 = body => { assert.deepStrictEqual([body[0], body[1], body[2]], [1, 0xff, 0xfe]); return body.slice(3).toString('utf16le'); };

describe('car media tag: ID3v2.3 for the car\'s media display', () => {
    it('title in UTF-16 with a BOM, the poster as the front cover, nothing else', () => {
        const pic = jpeg(1000);
        const f = parse(buildId3({ title: 'FIXTURE Фильм — «Кафе»', jpeg: pic }));
        assert.deepStrictEqual(Object.keys(f).sort(), ['APIC', 'TIT2']);
        assert.strictEqual(utf16(f.TIT2), 'FIXTURE Фильм — «Кафе»');
        assert.strictEqual(f.APIC.toString('latin1', 0, 13), '\0image/jpeg\0\x03');
        assert.strictEqual(f.APIC[13], 0, 'empty description');
        assert.ok(f.APIC.slice(14).equals(pic));
    });
    it('cleans the title, cuts it, leaves out what is not there', () => {
        assert.strictEqual(utf16(parse(buildId3({ title: ' a\u0000\u200bb\n\tc ' })).TIT2), 'a b c');
        assert.strictEqual(Array.from(utf16(parse(buildId3({ title: 'я'.repeat(300) })).TIT2)).length, 120);
        assert.deepStrictEqual(Object.keys(parse(buildId3({ jpeg: jpeg(100) }))), ['APIC']);
        assert.deepStrictEqual(Object.keys(parse(buildId3({ title: 'x', jpeg: Buffer.from('<html>FIXTURE</html>') }))), ['TIT2'], 'not a JPEG: no cover');
        assert.strictEqual(buildId3({}).length, 0);
    });
    it('"Фильм" or "S1E2 Сериал"; the sources screen\'s own label is not repeated', () => {
        assert.strictEqual(displayTitle('FIXTURE Фильм', { tmdbType: 'movie', tmdbId: 1 }), 'FIXTURE Фильм');
        assert.strictEqual(displayTitle('FIXTURE Сериал', { tmdbType: 'tv', tmdbId: 1, season: 1, episode: 2 }), 'S1E2 FIXTURE Сериал');
        assert.strictEqual(displayTitle('FIXTURE Сериал · S1E2', { tmdbType: 'tv', tmdbId: 1, season: 1, episode: 2 }), 'S1E2 FIXTURE Сериал');
        assert.strictEqual(displayTitle('FIXTURE Сериал', { tmdbType: 'tv', tmdbId: 1, season: 1 }), 'FIXTURE Сериал');
    });
    it('the biggest tag fits the player\'s limit and its base64 the session.open schema', () => {
        const b = buildId3({ title: 'я'.repeat(500), jpeg: jpeg(POSTER_MAX) });
        assert.ok(b.length <= TAG_MAX, b.length + ' bytes');
        const v = P.validateCommand(P.CTL_COMMANDS, 'session.open', { session: 'a'.repeat(32), url: 'http://127.0.0.1:1/FIXTURE', audioTag: b.toString('base64') });
        assert.ok(v.ok, JSON.stringify(v));
        assert.ok(!P.validateCommand(P.CTL_COMMANDS, 'session.open', { session: 'a'.repeat(32), url: 'http://127.0.0.1:1/FIXTURE', audioTag: 'not base64!' }).ok);
    });
});

describe('car media tag: the poster', () => {
    function fakeHttp(bodies, seen) {
        return { request: o => { seen.push(o.url); const b = bodies[o.url.split('/t/p/')[1]]; return b instanceof Error ? Promise.reject(b) : Promise.resolve(b === undefined ? { status: 404, body: Buffer.alloc(0) } : { status: 200, body: b }); } };
    }
    it('w154 from TMDB\'s image host; w92 when that is too big; a failure is a tag without a picture', async () => {
        const seen = [], small = jpeg(5000);
        let t = createCarMediaTag({ http: fakeHttp({ 'w154/FIXTURE.jpg': jpeg(POSTER_MAX + 1), 'w92/FIXTURE.jpg': small }, seen) });
        let f = parse(Buffer.from(await t.tag({ title: 'FIXTURE', posterPath: '/FIXTURE.jpg' }), 'base64'));
        assert.deepStrictEqual(seen, ['https://image.tmdb.org/t/p/w154/FIXTURE.jpg', 'https://image.tmdb.org/t/p/w92/FIXTURE.jpg']);
        assert.ok(f.APIC.slice(14).equals(small));
        for (const bodies of [{}, { 'w154/FIXTURE.jpg': Buffer.from('FIXTURE not a picture') }, { 'w154/FIXTURE.jpg': Object.assign(new Error('FIXTURE'), { code: 'ETIMEDOUT' }) }]) {
            t = createCarMediaTag({ http: fakeHttp(bodies, []) });
            f = parse(Buffer.from(await t.tag({ title: 'FIXTURE', posterPath: '/FIXTURE.jpg' }), 'base64'));
            assert.deepStrictEqual(Object.keys(f), ['TIT2']);
        }
        const none = [];
        t = createCarMediaTag({ http: fakeHttp({}, none) });
        for (const p of [undefined, '/../x.jpg', 'FIXTURE.jpg', '/FIXTURE.png']) await t.tag({ title: 'x', posterPath: p });
        assert.deepStrictEqual(none, [], 'only TMDB JPEG paths are asked for');
        assert.strictEqual(await createCarMediaTag({ http: null }).tag({}), null, 'nothing to say: no tag');
    });
    it('a poster that does not come in time does not hold the tag back', async () => {
        const t = createCarMediaTag({ http: { request: () => new Promise(() => {}) }, posterMs: 50 });
        const at = Date.now();
        const f = parse(Buffer.from(await t.tag({ title: 'FIXTURE', posterPath: '/FIXTURE.jpg' }), 'base64'));
        assert.ok(Date.now() - at < 1000);
        assert.deepStrictEqual(Object.keys(f), ['TIT2']);
    });
});

describe('car media tag: session.open', () => {
    let dir, ts;
    before(async () => { dir = tmp.mkdtemp('cd-cartag-'); ts = await startMock('torrserver', { readyAfter: 0 }); });
    after(async () => { if (ts) await ts.close(); tmp.rmrf(dir); });

    async function prepare(name, on, caps, tagOk) {
        const entry = { entryId: 'ts-a', url: ts.origin };
        const rec = { result: { uri: { magnet: 'magnet:?xt=urn:btih:' + HASH } }, media: { tmdbType: 'movie', tmdbId: 900002, title: 'FIXTURE film' } };
        const opened = [], asked = [];
        const fakeCtl = { closed: false, hello: { caps: caps }, openSession: a => { opened.push(a); return Promise.resolve({}); }, close: () => {} };
        const pb = createPlayback({
            settings: { primaryTorrServer: () => entry, value: k => (k === 'player.carInfo' ? on : undefined) }, sources: { get: () => rec },
            library: { progressOf: () => undefined }, history: null, http: createNodeHttpAdapter(), stateDir: path.join(dir, name),
            playerCtlPath: path.join(dir, 'FAKE-ctl.sock'), connectCtl: () => Promise.resolve(fakeCtl), pollMs: 1, preloadIntervalMs: 1, preloadStallMs: 500,
            carTag: { tag: info => { asked.push(info); return Promise.resolve(tagOk ? buildId3({ title: info.title }).toString('base64') : null); } }
        });
        pb.open();
        const ctx = { signal: { aborted: false, addEventListener: () => {}, removeEventListener: () => {} }, event: () => {} };
        const r = await pb.prepare({ sourceId: 'FIXTURE-src', item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE Фильм', posterPath: '/FIXTURE.jpg', fileIndex: 3 }, ctx);
        pb.close();
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(opened.length, 1);
        return { so: opened[0], asked: asked };
    }
    // 0.1.7: always on; player.carInfo is a legacy key Core ignores (unset, false or true: the same)
    [['unset', undefined], ['legacy false', false], ['legacy true', true]].forEach(c => it('always on (player.carInfo ' + c[0] + '): the title and the poster path go to the tag, the tag to session.open', async function () {
        this.timeout(10000);
        const x = await prepare(c[0].replace(' ', '-'), c[1], ['sw', 'audio_tag'], true);
        assert.deepStrictEqual(x.asked.map(i => [i.title, i.posterPath]), [['FIXTURE Фильм', '/FIXTURE.jpg']]);
        assert.strictEqual(utf16(parse(Buffer.from(x.so.audioTag, 'base64')).TIT2), 'FIXTURE Фильм');
    }));
    it('an older player (no audio_tag cap) or no tag: session.open as before', async function () {
        this.timeout(10000);
        assert.ok(!('audioTag' in (await prepare('old', undefined, ['sw'], true)).so));
        assert.ok(!('audioTag' in (await prepare('none', undefined, ['sw', 'audio_tag'], false)).so));
    });
});

describe('player.carInfo: a legacy key since 0.1.7', () => {
    const { Settings } = require('../settings');
    let dir;
    before(() => { dir = tmp.mkdtemp('cd-carinfo-'); });
    after(() => tmp.rmrf(dir));
    it('still accepted, stored, read back after a restart, exported and imported (stored settings and older UIs keep working)', () => {
        const s = new Settings({ dir: path.join(dir, 'a') });
        s.load();
        assert.strictEqual(s.value('player.carInfo'), false, 'default as in 0.1.6');
        s.set({ 'player.carInfo': true });
        const again = new Settings({ dir: path.join(dir, 'a') });
        again.load();
        assert.strictEqual(again.value('player.carInfo'), true);
        assert.strictEqual(again.publicView()['player.carInfo'], true);
        const doc = again.exportDoc();
        const other = new Settings({ dir: path.join(dir, 'b') });
        other.load();
        const r = other.importDoc(doc);
        assert.ok(r.applied.indexOf('player.carInfo') >= 0, JSON.stringify(r));
        assert.strictEqual(other.value('player.carInfo'), true);
        assert.throws(() => other.set({ 'player.carInfo': 'yes' }), /player.carInfo/, 'still validated as a bool');
    });
});
