// SPDX-License-Identifier: MIT
// Tests of the deploy helpers' pure parts (scripts/setup.mjs). No network; FIXTURE values only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickChat, tokenLooksValid, workerUrl, normalizeUsername } from '../scripts/setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const msg = (id, date, chat, text, from) => ({ update_id: id, message: { date: date, chat: chat, text: text, from: from || { is_bot: false } } });

describe('pickChat', () => {
    const updates = [
        msg(1, 100, { id: 11, type: 'private' }, '/start', { is_bot: false, username: 'Owner' }),
        msg(2, 300, { id: -22, type: 'group' }, '/start'),
        msg(3, 200, { id: 33, type: 'private' }, 'hello'),
        msg(4, 250, { id: 44, type: 'private' }, '/start abc', { is_bot: false, username: 'someone' }),
        msg(5, 260, { id: 55, type: 'private' }, '/start', { is_bot: true }),
        { update_id: 6, edited_message: { date: 999, chat: { id: 66, type: 'private' }, text: '/start' } },
        msg(7, 250, { id: 77, type: 'private' }, '/start@cinedrive_fixture_bot', { is_bot: false })
    ];
    it('a username is required: without it nothing is picked (a stranger could have sent /start)', () => {
        assert.equal(pickChat(updates), null);
        assert.equal(pickChat(updates, ''), null);
        assert.equal(pickChat(updates, '@'), null);
        assert.equal(normalizeUsername('ab'), null);
        assert.equal(normalizeUsername('@Owner_1'), 'owner_1');
    });
    it('username filter, case-insensitive, with or without @; newest of that user wins', () => {
        assert.equal(pickChat(updates, '@owner').chatId, 11);
        assert.equal(pickChat(updates, 'SOMEONE').chatId, 44);
        assert.equal(pickChat(updates, 'nobody'), null);
        const more = updates.concat([msg(8, 400, { id: 88, type: 'private' }, '/start', { is_bot: false, username: 'OWNER' }),
            msg(9, 500, { id: 99, type: 'private' }, '/start', { is_bot: false, username: 'stranger' })]);
        assert.equal(pickChat(more, 'owner').chatId, 88);
    });
    it('bots, groups, edited messages and other texts are ignored', () => {
        assert.equal(pickChat([msg(1, 1, { id: 1, type: 'private' }, '/startle', { is_bot: false, username: 'owner' })], 'owner'), null);
        assert.equal(pickChat([msg(1, 1, { id: 1, type: 'private' }, '/start', { is_bot: true, username: 'owner' })], 'owner'), null);
        assert.equal(pickChat([msg(1, 1, { id: -1, type: 'group' }, '/start', { is_bot: false, username: 'owner' })], 'owner'), null);
        assert.equal(pickChat(null, 'owner'), null);
    });
});

describe('deploy helpers', () => {
    it('token shape check', () => {
        assert.equal(tokenLooksValid('123456789:FIXTURE_fake_token_AAAAAAAAAAAAAAAAAAAAAA'), true);
        assert.equal(tokenLooksValid(''), false);
        assert.equal(tokenLooksValid(undefined), false);
        assert.equal(tokenLooksValid('abc:def'), false);
    });
    it('wrangler.toml has no secrets and binds the ReportGate Durable Object (SQLite migration)', () => {
        const text = fs.readFileSync(path.join(here, '..', 'wrangler.toml'), 'utf8');
        assert.ok(!/TELEGRAM_BOT_TOKEN\s*=|TELEGRAM_CHAT_ID\s*=/.test(text));
        assert.match(text, /\[\[durable_objects\.bindings\]\]\s*\nname = "REPORT_GATE"\s*\nclass_name = "ReportGate"/);
        assert.match(text, /new_sqlite_classes = \["ReportGate"\]/);
        assert.ok(!/kv_namespaces/.test(text));
    });
    it('the deploy workflow installs wrangler from the lockfile without install scripts and requires the username', () => {
        const wf = fs.readFileSync(path.join(here, '..', '..', '..', '.github', 'workflows', 'report-relay-deploy.yml'), 'utf8');
        assert.match(wf, /npm ci --ignore-scripts/);
        assert.ok(!/npm install --global/.test(wf));
        assert.match(wf, /TG_USERNAME: \$\{\{ secrets\.TELEGRAM_OWNER_USERNAME \}\}/);
        assert.ok(!/inputs\./.test(wf), 'no workflow inputs: they are public on a public repository');
        const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
        const lock = JSON.parse(fs.readFileSync(path.join(here, '..', 'package-lock.json'), 'utf8'));
        assert.match(pkg.devDependencies.wrangler, /^\d+\.\d+\.\d+$/, 'exact version');
        assert.equal(lock.packages['node_modules/wrangler'].version, pkg.devDependencies.wrangler);
        assert.match(wf, new RegExp("WRANGLER_VERSION: '" + pkg.devDependencies.wrangler.replace(/\./g, '\\.') + "'"));
    });
    it('worker URL', () => {
        assert.equal(workerUrl('cinedrive-report', 'fixture-sub'), 'https://cinedrive-report.fixture-sub.workers.dev');
        assert.throws(() => workerUrl('a/b', 'x'));
    });
});
