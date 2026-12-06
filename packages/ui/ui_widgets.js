// SPDX-License-Identifier: MIT
'use strict';
// Small composite widgets on the retained scene, styled by the theme: badges, progress bars, skeleton
// boxes (loading placeholders), a dialog layer that traps focus. Builders only; no state of their own.
const S = require('./scene');

/** Tone -> [background, text] colours. */
function tone(t, name) {
    const c = t.colors;
    if (name === 'ok') return ['#173A2C', c.success];
    if (name === 'warn') return ['#3A3017', c.warning];
    if (name === 'bad') return ['#3A1B1E', c.danger];
    if (name === 'accent') return [c.accentTint || '#14294A', c.accentHi];
    return [c.surfaceHigh, c.textDim];
}

/** A small rounded label: ui.Badge('k', '1080p', 'ok', theme). */
function Badge(key, text, toneName, t) {
    const tc = tone(t, toneName);
    return S.Row({ key: key, background: tc[0], radius: t.radius.sm, padding: [t.space(0.5), t.space(1.5)], align: 'center' })
        .add(S.Text({ key: key + ':t', text: text, style: t.type.secondary, color: tc[1] }));
}

/**
 * Horizontal bar, fraction 0..1 filled with the accent colour. width is required (px).
 * The fill is its own node, so a later update only changes its width.
 */
function ProgressBar(key, frac, width, t, opts) {
    const o = opts || {}, h = o.height || 6, f = Math.max(0, Math.min(1, frac || 0));
    const bar = S.Stack({ key: key, width: width, height: h, background: o.track || t.colors.outline, radius: h / 2 });
    bar.add(S.Row({ key: key + ':fill', width: Math.round(width * f), height: h, background: o.color || t.colors.accent, radius: h / 2, visible: f > 0 }));
    return bar;
}
/** Updates a ProgressBar made above. */
function setProgress(scene, key, frac) {
    const bar = scene.find(key), fill = scene.find(key + ':fill');
    if (!bar || !fill) return;
    const f = Math.max(0, Math.min(1, frac || 0));
    fill.set({ width: Math.round((bar.props.width || 0) * f), visible: f > 0 });
}

/** A loading placeholder box. */
function Skeleton(key, w, h, t, radius) {
    return S.Container({ key: key, width: w, height: h, background: t.colors.surfaceRaised, radius: radius != null ? radius : t.radius.md });
}

/**
 * A dialog over the whole screen: scrim, centred panel, focus trapped inside. Add it as the last child of
 * a Stack screen root; show/hide with visible. children: nodes for the panel (title, text, buttons).
 */
function Dialog(key, t, children, opts) {
    const o = opts || {};
    const layer = S.Stack({ key: key, fill: true, background: t.colors.scrim, visible: o.visible !== false, focusTrap: true });
    const panel = S.Column({ key: key + ':panel', alignX: 'center', alignY: 'center', width: o.width || 1000, background: t.colors.surface, radius: t.radius.lg, padding: t.space(4), gap: t.space(2), align: 'stretch', border: { width: 2, color: t.colors.outline } });
    panel.add(children);
    return layer.add(panel);
}

module.exports = { Badge: Badge, ProgressBar: ProgressBar, setProgress: setProgress, Skeleton: Skeleton, Dialog: Dialog, tone: tone };
