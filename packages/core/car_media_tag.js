// SPDX-License-Identifier: MIT
'use strict';
// The film's title and poster for the car's media display (instrument cluster, «Сейчас играет»), always on since 0.1.7
// (the 0.1.6 setting `player.carInfo` is a legacy key Core ignores; docs/PLAYER.md §4.3 "Car media display"). BMW's
// MediaPlayer is given only a file (playFile has no title argument), so the title goes into the file: an ID3v2.3 tag
// that the player puts in front of every ADTS file it cuts (session.open `audioTag`). The player adds a TPE1 frame of
// its own, "<start> / <length>" of the film, because the car's own time and length are those of the cut file, not of
// the film.
//
//   const t = createCarMediaTag({ http, log });                       // http: Core's TMDB image transport
//   const b64 = await t.tag({ title, item, posterPath }, { signal }); // base64 of the tag, or null (never throws)
//   buildId3({ title, jpeg })                                         // -> Buffer (exported for tests)
//
// Limits: the whole tag ≤ 40960 bytes (CD_ID3_MAX in native/player/src/id3tag.h, so the base64 fits a 64 KiB line);
// the poster is TMDB's w154 JPEG (w92 when that is over POSTER_MAX), never re-encoded; no picture is no failure.

const { onlyHost, IMAGE_HOST, OFFICIAL_IMAGE_BASE } = require('../providers/tmdb/tmdb_hosts');
const logSilent = require('../log/log').silent;

const TAG_MAX = 40960;
const POSTER_MAX = 32768;          // bytes of JPEG; leaves room for the title and the player's frame
const TITLE_CHARS = 120;
const POSTER_MS = 4000;            // the poster never holds a film back longer than this
const SIZES = ['w154', 'w92'];
const PATH_RE = /^\/[A-Za-z0-9._-]{1,200}\.jpg$/;

function frame(id, body) {
    const h = Buffer.alloc(10);
    h.write(id, 0, 4, 'latin1');
    h.writeUInt32BE(body.length, 4);   // ID3v2.3: a plain 32-bit size (v2.4 would be synchsafe)
    return Buffer.concat([h, body]);
}

/** UTF-16LE with its byte order mark (the only Unicode encoding of ID3v2.3). */
function utf16(s) { return Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(s, 'utf16le')]); }

function cleanTitle(s) {
    const t = String(s === undefined || s === null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim();
    const chars = Array.from(t);
    return chars.length > TITLE_CHARS ? chars.slice(0, TITLE_CHARS - 1).join('') + '…' : t;
}

/**
 * @param {{title?: string, jpeg?: Buffer}} o
 * @returns {Buffer} an ID3v2.3 tag (TIT2, APIC front cover), empty when there is nothing to say
 */
function buildId3(o) {
    const frames = [];
    const title = cleanTitle(o.title);
    if (title) frames.push(frame('TIT2', utf16(title)));
    if (Buffer.isBuffer(o.jpeg) && isJpeg(o.jpeg)) frames.push(frame('APIC', Buffer.concat([Buffer.from('\0image/jpeg\0\x03\0', 'latin1'), o.jpeg])));
    if (!frames.length) return Buffer.alloc(0);
    const body = Buffer.concat(frames), n = body.length;
    return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, (n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]), body]);
}

function isJpeg(b) { return b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9; }

/** What the car shows as the title: "Фильм", or "S1E2 Сериал" for an episode. */
function displayTitle(title, item) {
    const t = cleanTitle(title).replace(/ · S\d+(?:E\d+)?$/, '');      // the sources screen's label (itemLabel)
    if (item && item.tmdbType === 'tv' && Number.isInteger(item.season) && Number.isInteger(item.episode)) return cleanTitle('S' + item.season + 'E' + item.episode + ' ' + t);
    return t;
}

function createCarMediaTag(opts) {
    const http = opts.http ? onlyHost(opts.http, IMAGE_HOST) : null;
    const log = opts.log || logSilent;
    const posterMs = opts.posterMs || POSTER_MS;

    async function poster(path, signal) {
        if (!http || typeof path !== 'string' || !PATH_RE.test(path)) return null;
        for (const size of SIZES) {
            let res;
            try {
                res = await http.request({ method: 'GET', url: OFFICIAL_IMAGE_BASE + '/' + size + path, headers: { Accept: 'image/jpeg', 'User-Agent': 'CINEDRIVE' },
                    timeoutMs: posterMs, maxBytes: 2 * 1048576, signal: signal });
            } catch (e) {
                log.info('car poster: ' + String(e && e.code || 'error').slice(0, 24));
                return null;
            }
            const body = res && res.status === 200 ? (Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || '')) : null;
            if (!body || !isJpeg(body)) { log.info('car poster: ' + (body ? 'not a JPEG' : 'HTTP ' + (res && res.status | 0))); return null; }
            if (body.length <= POSTER_MAX) return body;
        }
        log.info('car poster: larger than ' + POSTER_MAX + ' bytes');
        return null;
    }

    /**
     * @param {{title?: string, item?: Object, posterPath?: string}} info
     * @param {{signal?: Object}} [o]
     * @returns {Promise<string|null>} base64 of the tag
     */
    async function tag(info, o) {
        try {
            const title = displayTitle(info.title, info.item);
            const jpeg = await Promise.race([poster(info.posterPath, o && o.signal), new Promise(r => { const t = setTimeout(() => r(null), posterMs + 500); if (t.unref) t.unref(); })]);
            let b = buildId3({ title: title, jpeg: jpeg });
            if (b.length > TAG_MAX) b = buildId3({ title: title });
            return b.length ? b.toString('base64') : null;
        } catch (e) {
            log.warn('car tag: ' + String(e && e.message || e).slice(0, 80));
            return null;
        }
    }

    return { tag: tag };
}

module.exports = { createCarMediaTag, buildId3, displayTitle, TAG_MAX, POSTER_MAX };
