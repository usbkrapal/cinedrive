// SPDX-License-Identifier: MIT
'use strict';
// The settings table is the UI <-> Core contract's (packages/core_api/core_api_settings.js,
// docs/CORE_API.md §4): one table for Core, the UI and the FAKE Core. Every default is empty or
// neutral: no hosts, no keys, nothing enabled (ADR-0007, ADR-0008). This file only re-exports it
// for older requires; the flat schema-1 keys of ADR-0012 are migrated by settings.js (migrateV1).

const S = require('../core_api/core_api_settings');

module.exports = { SETTINGS: S.SETTINGS, CONSENT_VERSION: S.CONSENT_VERSION };
