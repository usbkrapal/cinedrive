// SPDX-License-Identifier: MIT
'use strict';
// On-screen keyboard (packages/ui/osk.js): RU / EN / digits / symbols, URL quick keys, masked secrets.
// Full width (no rail), five rows of 88 px keys under the field so it fits the 638 px app area.
// «Готово» closes it and hands the value to args.onDone; Back closes it without a change.
// ADR-0020 rev 4: it does not open while moving (app.open refuses) and closes without a change when the car
// starts, unless mode 3 is armed (passengers; drive.restricted()). args.parkedOnly (wizard): never while moving.
// Covered by another screen at that moment, it leaves the stack all the same; coming on top (onShow) and every
// key press ask the live gate again, so it is never shown or typed on while blocked.
// Keys update the field node in place (no rebuild per key press); layout changes rebuild.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');

/** @param {{title: string, value?: string, mode?: string, maxLength?: number, onDone: function(string)}} args */
/** The end of a long value stays visible while typing. */
function tail(s) { const a = Array.from(s); return a.length > 64 ? '…' + a.slice(a.length - 63).join('') : s; }

function keyboardScreen(app, args) {
    const osk = new ui.Osk({ value: args.value || '', mode: args.mode || 'text', maxLength: args.maxLength || 256, layout: args.layout });
    const scr = { id: 'keyboard', initialFocus: null };
    scr.osk = osk;
    let open = true;
    const blocked = () => (args.parkedOnly ? app.drive.moving() : app.drive.restricted());
    /** Blocked now: off the stack, on top or covered, without a change. */
    const shut = () => {
        if (!blocked()) return false;
        const was = open;
        open = false;
        app.host.close(scr);
        if (was) app.toast(app.t('common.movingBlocked'));
        return true;
    };
    const onDrive = () => { shut(); };
    app.on('drive', onDrive);
    scr.onShow = onDrive;
    scr.onPop = () => { open = false; app.removeListener('drive', onDrive); };

    function label(k) {
        if (k.kind === 'clear') return app.t('kbd.clear');
        if (k.kind === 'done') return app.t('kbd.done');
        if (k.kind === 'space') return app.t('kbd.space');
        if (k.kind === 'reveal') return app.t(osk.reveal ? 'kbd.hide' : 'kbd.show');
        return k.label;
    }
    function updateField() {
        const n = app.host.scene.find('kbd:value');
        if (n) n.set({ text: tail(osk.display()) || ' ' });
        const ph = app.host.scene.find('kbd:placeholder');
        if (ph) ph.set({ visible: !osk.value });
        app.host.invalidate();
    }
    function press(k) {
        if (shut()) return;
        const shiftBefore = osk.shift;
        const r = osk.press(k.id);
        if (r.done) {
            const v = osk.value;
            app.host.back('done');
            try { args.onDone(v); } catch (e) { app.log.error('keyboard onDone: ' + (e && e.stack || e)); }
            return;
        }
        if (k.kind === 'char' || k.kind === 'insert' || k.kind === 'back' || k.kind === 'clear' || k.kind === 'space') {
            updateField();
            if (osk.shift !== shiftBefore) app.host.refresh(scr);   // shift released after one letter
        } else app.host.refresh(scr);
    }
    scr.press = press;

    scr.build = function (ctx) {
        const t = ctx.theme, v = ctx.view, W = v.safe.w - 2 * t.space(2), gap = t.space(0.75);
        const col = ui.Column({ key: 'kbd', grow: 1, padding: t.space(2), gap: t.space(1.5), align: 'stretch', background: t.colors.bg });
        const field = ui.Stack({ key: 'kbd:field', height: t.touch.minTarget, background: t.colors.surfaceHigh, radius: t.radius.md, padding: [0, t.space(3)] });
        field.add(ui.Text({ key: 'kbd:placeholder', text: args.title || '', style: t.type.body, color: t.colors.textDim, alignY: 'center', visible: !osk.value }));
        field.add(ui.Text({ key: 'kbd:value', text: tail(osk.display()) || ' ', style: t.type.body, color: t.colors.text, alignY: 'center', alignX: 'start', width: W - t.space(6) }));
        col.add(field);
        osk.keys().forEach((row, r) => {
            const units = row.reduce((a, k) => a + (k.wide || 1), 0);
            const unitW = Math.min(150, Math.floor((W - gap * (row.length - 1)) / Math.max(units, 10)));
            const rowNode = ui.Row({ key: 'kbd:r' + r, gap: gap, justify: 'center', focusScope: 'kbd' });
            row.forEach((k, i) => {
                const w = unitW * (k.wide || 1) + gap * ((k.wide || 1) - 1);
                const primary = k.kind === 'done';
                rowNode.add(ui.Button({ key: 'kbd:k' + r + '_' + i, label: label(k), variant: primary ? 'primary' : 'secondary', width: w, height: t.touch.minTarget, padding: 0, radius: t.radius.md, labelStyle: t.type.body, onPress: () => press(k) }, t));
            });
            col.add(rowNode);
        });
        return kit.frame(ctx, null, col);
    };
    return scr;
}

module.exports = { keyboardScreen: keyboardScreen };
