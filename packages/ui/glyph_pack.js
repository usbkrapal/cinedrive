// SPDX-License-Identifier: MIT
'use strict';
// Shelf packing of glyph bitmaps into atlas pieces (used by tools/bake_fonts.js; tested on its own).
// mgu-render keeps all apps' atlases in one texture of two 1024 x 4096 columns, and an atlas taller
// than the free rows of a column fails to show; atlases over 2048 rows are therefore split into
// 512-row pieces, as RideTube does (MGU_COMPATIBILITY §4.3, VERIFIED). A shelf never straddles pieces.

const DEFAULTS = { width: 1024, maxRows: 2048, pieceRows: 512, spacing: 1 };

/**
 * @param {Array<{id: (number|string), w: number, h: number}>} items glyph boxes (w or h 0: no bitmap)
 * @param {{width?: number, maxRows?: number, pieceRows?: number, spacing?: number}} [opts]
 * @returns {{pieces: Array<{w:number, h:number}>, place: Map<(number|string), {piece:number, x:number, y:number}>}}
 */
function packGlyphs(items, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const boxes = items.filter(it => it.w > 0 && it.h > 0).slice()
        .sort((a, b) => (b.h - a.h) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    boxes.forEach(b => { if (b.w + o.spacing > o.width) throw new Error('glyph ' + b.id + ' wider than the atlas'); });
    const single = shelves(boxes, o, Infinity);
    if (single.pieces[0].h <= o.maxRows) return single;
    boxes.forEach(b => { if (b.h + o.spacing > o.pieceRows) throw new Error('glyph ' + b.id + ' taller than a piece'); });
    return shelves(boxes, o, o.pieceRows);
}

function shelves(boxes, o, limit) {
    const pieces = [{ w: o.width, h: 0 }], place = new Map();
    let piece = 0, x = 0, y = 0, rowH = 0;
    boxes.forEach(b => {
        if (x + b.w + o.spacing > o.width) { y += rowH; x = 0; rowH = 0; }
        if (y + b.h + o.spacing > limit) { pieces[piece].h = y; pieces.push({ w: o.width, h: 0 }); piece++; x = 0; y = 0; rowH = 0; }
        place.set(b.id, { piece: piece, x: x, y: y });
        x += b.w + o.spacing;
        rowH = Math.max(rowH, b.h + o.spacing);
        pieces[piece].h = Math.max(pieces[piece].h, y + rowH);
    });
    pieces.forEach(p => { if (!p.h) p.h = 1; });
    return { pieces: pieces, place: place };
}

/**
 * Copies bitmaps into piece alpha buffers.
 * @param {{pieces: Array<{w:number,h:number}>, place: Map}} pack
 * @param {Map<(number|string), {w:number, h:number, alpha:Buffer}>} bitmaps
 * @returns {Buffer[]}
 */
function composePieces(pack, bitmaps) {
    const bufs = pack.pieces.map(p => Buffer.alloc(p.w * p.h));
    pack.place.forEach((pl, id) => {
        const bm = bitmaps.get(id), P = pack.pieces[pl.piece], dst = bufs[pl.piece];
        for (let row = 0; row < bm.h; row++) bm.alpha.copy(dst, (pl.y + row) * P.w + pl.x, row * bm.w, (row + 1) * bm.w);
    });
    return bufs;
}

module.exports = { packGlyphs: packGlyphs, composePieces: composePieces, DEFAULTS: DEFAULTS };
