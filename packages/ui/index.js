// SPDX-License-Identifier: MIT
'use strict';
// CINEDRIVE native UI framework (packages/ui). See packages/ui/README.md and
// docs/adr/0011-ui-runtime-and-renderer-link.md. Staged as ui.js in the flat app folder (ADR-0010).
const theme = require('./theme_midnight');
const opWriter = require('./op_writer');
const scene = require('./scene');
const layout = require('./layout');
const textEngine = require('./text_engine');
const imageCache = require('./image_cache');
const png = require('./png_codec');
const posterSynth = require('./poster_synth');
const focus = require('./focus');
const navStack = require('./nav_stack');
const renderProto = require('./render_proto');
const renderLink = require('./render_link');
const uiHost = require('./ui_host');
const Rotary = require('./rotary');
const osk = require('./osk');
const widgets = require('./ui_widgets');

/** The baked faces (Inter, OFL-1.1; packages/ui/fonts). */
function defaultFaces() {
    return { regular: require('./fonts/ui_font_regular'), bold: require('./fonts/ui_font_bold') };
}

/** The bundled SYNTHETIC test poster, decoded: { w, h, rgba } (straight RGBA). */
function syntheticPoster() {
    const m = require('./assets/synthetic_poster_png');
    return png.decodePng(Buffer.from(m.png, 'base64'));
}

module.exports = {
    theme: theme, OP: opWriter.OP, OpWriter: opWriter.OpWriter, color: opWriter.color, disassemble: opWriter.disassemble,
    Scene: scene.Scene, Node: scene.Node, scrollBy: scene.scrollBy,
    Screen: scene.Screen, Container: scene.Container, Row: scene.Row, Column: scene.Column, Stack: scene.Stack, Grid: scene.Grid,
    ScrollView: scene.ScrollView, Text: scene.Text, Image: scene.Image, Video: scene.Video, Button: scene.Button, FocusRing: scene.FocusRing,
    layout: layout, TextEngine: textEngine.TextEngine, ImageCache: imageCache.ImageCache, MiB: imageCache.MiB, PENDING: imageCache.PENDING,
    decodePng: png.decodePng, encodePng: png.encodePng, premultiply: png.premultiply, makePoster: posterSynth.makePoster, tint: posterSynth.tint,
    FocusEngine: focus.FocusEngine, NavStack: navStack.NavStack, Rotary: Rotary,
    renderProto: renderProto, createRenderLinkClass: renderLink.createRenderLinkClass,
    UiHost: uiHost.UiHost, viewportFor: uiHost.viewportFor, fullAreaFor: uiHost.fullAreaFor,
    Osk: osk.Osk, Badge: widgets.Badge, ProgressBar: widgets.ProgressBar, setProgress: widgets.setProgress, Skeleton: widgets.Skeleton, Dialog: widgets.Dialog, tone: widgets.tone,
    defaultFaces: defaultFaces, syntheticPoster: syntheticPoster
};
