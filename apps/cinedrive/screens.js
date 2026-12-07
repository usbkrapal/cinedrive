// SPDX-License-Identifier: MIT
'use strict';
// Screen registry: app.open(name, args) -> host.push(screens[name](args)). Screens never require each
// other; they navigate by name through ctx.app, so there are no require cycles.
const { homeScreen } = require('./screen_home');
const { browseScreen } = require('./screen_browse');
const { searchScreen } = require('./screen_search');
const { filterScreen } = require('./screen_filter');
const { detailsScreen, personScreen } = require('./screen_details');
const { sourcesScreen, filesScreen } = require('./screen_sources');
const { playerScreen } = require('./screen_player');
const { libraryScreen } = require('./screen_library');
const { settingsScreen, entryEditor, consentScreen } = require('./screen_settings');
const { wizardScreen } = require('./screen_wizard');
const { diagScreen } = require('./screen_diag');
const { keyboardScreen } = require('./screen_keyboard');
const { reportScreen } = require('./screen_report');

function createScreens(app) {
    return {
        home: () => homeScreen(app),
        /** A rail section (opened over Home). */
        section(id) {
            if (id === 'search') return searchScreen(app);
            if (id === 'filter') return filterScreen(app);
            if (id === 'library') return libraryScreen(app);
            if (id === 'settings') return settingsScreen(app, {});
            return browseScreen(app, id);
        },
        search: () => searchScreen(app),
        browse: a => browseScreen(app, a.section),
        details: a => detailsScreen(app, a),
        person: a => personScreen(app, a),
        sources: a => sourcesScreen(app, a),
        files: a => filesScreen(app, a),
        player: a => playerScreen(app, a),
        library: () => libraryScreen(app),
        settings: a => settingsScreen(app, a),
        editParser: a => entryEditor(app, 'parser', a),
        editTs: a => entryEditor(app, 'ts', a),
        consent: a => consentScreen(app, a),
        wizard: () => wizardScreen(app),
        diag: () => diagScreen(app),
        keyboard: a => keyboardScreen(app, a),
        report: a => reportScreen(app, a)
    };
}

module.exports = { createScreens: createScreens };
