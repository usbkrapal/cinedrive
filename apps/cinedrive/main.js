// SPDX-License-Identifier: MIT
'use strict';
// CINEDRIVE OAP app entry (the kit build renames it to javascript/app.js). Only the kit glue lives
// here: the kit runtime is at ./kit/ inside the built app, and packages/ code must not require it
// (ADR-0010), so its objects are passed in. Everything else: cinedrive_app.js, packages/ui.
const mgu = require('./kit/mgu');
const { RenderClient } = require('./kit/renderd');
const app = require('./cinedrive_app');

mgu.run({
    start(ctx) {
        try {
            app.start(ctx, { RenderClient: RenderClient, process: process });
        } catch (e) {
            // never let the UI process die (an unexpected exit wipes the app's data, MGU_COMPATIBILITY §6)
            if (ctx && ctx.log) ctx.log.error('CINEDRIVE start failed: ' + (e && e.stack || e));
        }
        return Promise.resolve();
    }
});
