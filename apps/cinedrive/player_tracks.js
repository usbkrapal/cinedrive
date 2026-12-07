// SPDX-License-Identifier: MIT
'use strict';
// The list of audio tracks over the film (docs/UI.md §2 «Audio list»), opened by the audio button. A panel at the right;
// the film plays on. Its layer is a focus trap, so the player's panels do not hide and the knob stays in the list. A
// tap outside the panel closes it. ADR-0020: mode 3's off switch stands inside the trap (o.off), above the panel: it
// stays on screen and acts on the first touch while the list is open.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const T = require('./audio_tracks');
const { Icon } = require('./player_icons');

const WIDTH = 640, EDGE = 16, OFF_H = 104;

/** One track: the mark, the language with the track's title, below it number, codec, channels. */
function row(ctx, tr, i, on, width, press) {
    const t = ctx.theme, c = t.colors, app = ctx.app, key = 'pl:track' + i, ok = T.playable(tr);
    const name = T.langName(app, tr) + (tr.title ? ' · ' + tr.title : '');
    const info = [ok ? app.t('audio.track', { n: i + 1 }) : '', T.codecName(tr), T.channels(app, tr.channels)].filter(Boolean).join(' · ');
    const textW = width - 2 * t.space(2) - 36 - t.space(2);
    // a track the player cannot play stays reachable for the knob: a press says why
    return ui.Button({ key: key, variant: 'secondary', radius: t.radius.md, justify: 'start', padding: [t.space(1), t.space(2)], gap: t.space(2), minHeight: t.touch.minTarget, background: ok ? undefined : c.transparent, onPress: press }, t).add(
        ok ? kit.radio(ctx, key + ':mark', on, on ? c.accentHi : c.textDim) : ui.Container({ key: key + ':mark', width: 36, height: 36 }),
        ui.Column({ key: key + ':text', gap: 2 }).add(
            ui.Text({ key: key + ':name', text: name, style: on ? t.type.bodyStrong : t.type.body, color: ok ? c.text : c.textDim, width: textW }),
            ui.Text({ key: key + ':info', text: info + (ok ? '' : ' · ' + app.t('audio.unsupported')), style: t.type.secondary, color: c.textDim, width: textW })));
}

/**
 * @param {object} ctx @param {{tracks: Object[], current: Object|null, message: string, off: object|null, pick:
 *   function(Object), find: function()|null, findLocked: boolean, close: function()}} o off: the off switch's layer
 */
function trackList(ctx, o) {
    const t = ctx.theme, c = t.colors, app = ctx.app, H = ctx.view.safe.h, top = o.off ? OFF_H : EDGE, inner = WIDTH - 2 * t.space(2);
    const head = ui.Row({ key: 'pl:list:head', align: 'center', justify: 'spaceBetween', padding: [0, 0, 0, t.space(2)] }).add(
        ui.Text({ key: 'pl:list:title', text: app.t('audio.title'), style: t.type.section, color: c.text }),
        ui.Button({ key: 'pl:list:close', variant: 'ghost', minWidth: t.touch.minTarget, minHeight: t.touch.minTarget, padding: 0, radius: t.radius.pill, onPress: o.close }, t).add(Icon({ key: 'pl:list:close:icon', name: 'close', width: 40, height: 40, color: c.text })));
    const list = ui.ScrollView({ key: 'pl:list:scroll', direction: 'y', grow: 1, gap: t.space(1), align: 'stretch', padding: [t.space(1), t.space(1)] });
    const rowW = inner - 2 * t.space(1), lines = (s, style, max) => ctx.text.wrap(s, style, rowW, max).length * ctx.text.metrics(style).lineHeight;
    // No higher than its content: the film shows under a short list. «Найти другую озвучку» stands under the list, always
    // in sight; a list that scrolls ends in the middle of a row, so that it never looks finished.
    const gap = t.space(1), one = t.touch.minTarget, head2 = o.message ? lines(o.message, t.type.secondary, 4) + gap : 0;
    const rows = o.tracks.length ? o.tracks.length * (one + gap) : lines(app.t('audio.none'), t.type.body, 2) + gap;
    const frame = t.space(3) + one + gap + (o.find ? one + gap : 0), room = H - top - EDGE - frame;
    let view = 2 * gap + head2 + rows - gap;
    if (view > room) {
        const cut = (room - gap - head2) % (one + gap);
        view = room - cut + (cut >= one / 2 ? one / 2 : room - gap - head2 > 2 * one ? -gap - one / 2 : cut);
    }
    const height = frame + view;
    if (o.message) list.add(ui.Text({ key: 'pl:list:msg', text: o.message, style: t.type.secondary, color: c.warning, maxLines: 4, width: rowW }));
    if (!o.tracks.length) list.add(ui.Text({ key: 'pl:list:none', text: app.t('audio.none'), style: t.type.body, color: c.textDim, maxLines: 2, width: rowW }));
    o.tracks.forEach((tr, i) => list.add(row(ctx, tr, i, tr === o.current && T.playable(tr), rowW, () => o.pick(tr))));
    const find = o.find ? ui.Button({ key: 'pl:list:find', label: app.t('audio.find'), variant: 'secondary', radius: t.radius.md, labelColor: o.findLocked ? c.textDisabled : undefined, onPress: o.find }, t) : null;
    // the panel's own onPress keeps a tap between the rows from reaching the layer (which closes the list)
    const panel = ui.Column({ key: 'pl:list:panel', alignX: 'end', alignY: 'start', width: WIDTH, height: height, focusScope: 'pl:list:panel', align: 'stretch', gap: t.space(1), padding: [t.space(1), t.space(2), t.space(2), t.space(2)], background: c.surface, radius: t.radius.lg, border: { width: 2, color: c.outline }, onPress: () => {} }).add(head, list, find);
    return ui.Stack({ key: 'pl:list', fill: true, focusTrap: true, onPress: o.close }).add(
        ui.Stack({ key: 'pl:list:place', fill: true, padding: [top, EDGE, EDGE, 0] }).add(panel), o.off);
}
/** The row focus starts on. */
function firstFocus(tracks, cur) { const i = cur && T.playable(cur) ? tracks.indexOf(cur) : -1; return i >= 0 ? 'pl:track' + i : 'pl:list:find'; }

module.exports = { trackList: trackList, firstFocus: firstFocus, WIDTH: WIDTH };
