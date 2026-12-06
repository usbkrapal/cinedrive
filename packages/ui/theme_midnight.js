// SPDX-License-Identifier: MIT
'use strict';
// Theme "Midnight Cinema": the design tokens every screen uses. Numbers are logical px of the
// renderer placement (scale 1 on the 1920x720 centre display, ARCHITECTURE §6.1).
// Ranges asked for by the UI brief (checked by packages/ui/test/theme.test.js):
//   spacing on an 8 px grid; body 28-32, secondary 22-24, section 36-44, hero 48-64;
//   focus outline 3-4 px; touch targets >= 88 px. One documented exception (docs/DESIGN.md §5):
//   touch.compactMin, for full-width list items that touch each other (the rail, 8 items in 638 px).

/** @typedef {{bg:string, surface:string, surfaceRaised:string, surfaceHigh:string, outline:string,
 *  text:string, textDim:string, textDisabled:string, accent:string, accentHi:string, accentTint:string, accentTintHi:string, success:string, warning:string,
 *  danger:string, scrim:string, transparent:string}} ThemeColors */

const GRID = 8;

/** @type {ThemeColors} */
const colors = Object.freeze({
    bg: '#080A0E',             // screen background
    surface: '#10141A',        // navigation rail, panels
    surfaceRaised: '#141820',  // cards
    surfaceHigh: '#1B2029',    // secondary buttons, focused rail item
    outline: '#252B34',        // hairlines, card borders
    text: '#F5F7FA',
    textDim: '#929CAA',
    textDisabled: '#5A6370',   // unavailable items (rail sections locked while moving); exempt from 4.5:1 (WCAG 1.4.3)
    accent: '#278CFF',         // primary action
    accentHi: '#65B2FF',       // focus ring, focused primary
    accentTint: '#14294A',     // selected item background (rail section), accent badge
    accentTintHi: '#1C3966',   // selected item while focused
    success: '#36C98F',
    warning: '#F5B94C',
    danger: '#F06464',
    scrim: '#080A0EDB',        // text backdrop over pictures (bg at 86 %: textDim >= 4.5:1 even over a white picture)
    transparent: '#00000000'
});

/** n grid steps in px */
function space(n) { return GRID * n; }

const spacing = Object.freeze({ grid: GRID, xxs: space(0.5), xs: space(1), sm: space(2), md: space(3), lg: space(4), xl: space(6), xxl: space(8) });

/** weight: 'regular' | 'bold' (the two baked faces, packages/ui/fonts) */
const type = Object.freeze({
    hero: Object.freeze({ size: 56, weight: 'bold' }),
    section: Object.freeze({ size: 40, weight: 'bold' }),
    body: Object.freeze({ size: 30, weight: 'regular' }),
    bodyStrong: Object.freeze({ size: 30, weight: 'bold' }),
    secondary: Object.freeze({ size: 24, weight: 'regular' }),
    secondaryStrong: Object.freeze({ size: 24, weight: 'bold' })
});

const radius = Object.freeze({ sm: space(1), md: space(2), lg: space(3), pill: 999 });

const focus = Object.freeze({ width: 4, offset: 4, color: colors.accentHi });

const touch = Object.freeze({ minTarget: 88, compactMin: 72 });

const theme = Object.freeze({ name: 'Midnight Cinema', colors: colors, spacing: spacing, space: space, type: type, radius: radius, focus: focus, touch: touch });

module.exports = theme;
