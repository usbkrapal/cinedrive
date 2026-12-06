// SPDX-License-Identifier: MIT
// Deploy helpers for .github/workflows/report-relay-deploy.yml (README.md "Deploy"). Node ≥ 20.
// Secrets come only from the environment and are never printed: not the bot token, not the Cloudflare
// token; the chat id is masked (::add-mask::) and handed over in a file under $RUNNER_TEMP.
//
//   node scripts/setup.mjs check-token                 TELEGRAM_BOT_TOKEN shape + getMe; prints the bot's @username
//   node scripts/setup.mjs find-chat OUT USERNAME      newest private /start from @USERNAME (required) → OUT
//   node scripts/setup.mjs worker-url NAME             CLOUDFLARE_* env; prints https://NAME.<sub>.workers.dev (Core POSTs to it + /report)
//   node scripts/setup.mjs smoke URL                   POST {} to URL/report must answer 400 bad_schema (sends nothing to Telegram)
//   node scripts/setup.mjs send-test CHAT_FILE         sendMessage «CINEDRIVE: отчёты будут приходить сюда»

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const TG = 'https://api.telegram.org';
export const CF = 'https://api.cloudflare.com/client/v4';
// getUpdates: offset -N returns the newest N pending updates (older ones are dropped by Telegram, which
// is harmless for this bot). Without it, getUpdates returns the OLDEST 100, so with more pending updates
// the owner's newest /start would never be seen.
export const UPDATES_WINDOW = 100;
export const TEST_TEXT = 'CINEDRIVE: отчёты будут приходить сюда';

export function tokenLooksValid(t) { return typeof t === 'string' && /^\d{5,12}:[A-Za-z0-9_-]{30,64}$/.test(t); }

export function normalizeUsername(u) {
    const v = String(u || '').trim().replace(/^@/, '');
    return /^[A-Za-z0-9_]{5,32}$/.test(v) ? v.toLowerCase() : null;
}

/**
 * Newest private-chat /start from a human whose @username is `username` (required: anyone who finds the
 * bot can send /start, so "the newest /start" alone could pick a stranger's chat). Usernames are unique
 * in Telegram and can only be set by their owner.
 */
export function pickChat(updates, username) {
    const want = normalizeUsername(username);
    if (!want) return null;
    let best = null;
    for (const u of updates || []) {
        const m = u && u.message;
        if (!m || !m.chat || m.chat.type !== 'private' || typeof m.text !== 'string') continue;
        if (!/^\/start(@\w+)?(\s|$)/.test(m.text.trim())) continue;
        if (m.from && m.from.is_bot) continue;
        if (!(m.from && typeof m.from.username === 'string' && m.from.username.toLowerCase() === want)) continue;
        if (m.chat.id !== m.from.id && m.from.id !== undefined) continue;
        if (!best || m.date > best.date || (m.date === best.date && u.update_id > best.updateId)) {
            best = { chatId: m.chat.id, date: m.date, updateId: u.update_id, username: m.from.username };
        }
    }
    return best;
}

export function workerUrl(name, subdomain) {
    if (!/^[a-z0-9-]{1,63}$/.test(name) || !/^[a-z0-9-]{1,63}$/.test(subdomain)) throw new Error('bad worker name or subdomain');
    return 'https://' + name + '.' + subdomain + '.workers.dev';
}

function die(msg) { console.error('error: ' + msg); process.exit(1); }
function env(name) { const v = process.env[name]; if (!v) die(name + ' is not set'); return v; }

async function tg(method, body) {
    const token = env('TELEGRAM_BOT_TOKEN');
    let res = null;
    // transient connect failures happen on CI runners; the error text is not printed (it holds the URL)
    for (let i = 1; i <= 4 && !res; i++) {
        try {
            res = await fetch(TG + '/bot' + token + '/' + method, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
                signal: AbortSignal.timeout(15000)
            });
        } catch (e) {
            const code = String((e && e.cause && e.cause.code) || (e && e.name) || 'error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40);
            if (i === 4) die('Telegram ' + method + ': network error (' + code + ')');
            console.log('Telegram ' + method + ': network error (' + code + '), retrying');
            await new Promise(r => setTimeout(r, 3000));
        }
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true) {
        // description is Telegram's own text (never contains the token); the URL is never printed
        die('Telegram ' + method + ' failed: HTTP ' + res.status + (data && data.description ? ' ' + String(data.description).slice(0, 200) : ''));
    }
    return data.result;
}

async function cf(method, p, body) {
    const res = await fetch(CF + p, {
        method: method,
        headers: { authorization: 'Bearer ' + env('CLOUDFLARE_API_TOKEN'), 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
    }).catch(() => die('Cloudflare API: network error'));
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.success !== true) {
        const errs = data && Array.isArray(data.errors) ? data.errors.map(e => e.code + ' ' + e.message).join('; ').slice(0, 300) : '';
        die('Cloudflare API ' + method + ' ' + p.replace(/accounts\/[^/]+/, 'accounts/<id>') + ': HTTP ' + res.status + ' ' + errs);
    }
    return data;
}

const commands = {
    async 'check-token'() {
        if (!tokenLooksValid(process.env.TELEGRAM_BOT_TOKEN)) die('TELEGRAM_BOT_TOKEN is empty or does not look like a bot token (digits:secret)');
        const me = await tg('getMe');
        console.log('bot: @' + me.username);
    },
    async 'find-chat'(out, username) {
        if (!out) die('usage: find-chat OUT USERNAME');
        if (!normalizeUsername(username)) die('the secret TELEGRAM_OWNER_USERNAME is required: your own Telegram @username (5-32 letters, digits, _)');
        const hook = await tg('getWebhookInfo');
        if (hook && hook.url) die('the bot has a webhook set; getUpdates does not work while it is set. Remove it (deleteWebhook) and rerun.');
        const updates = await tg('getUpdates', { allowed_updates: ['message'], offset: -UPDATES_WINDOW, limit: UPDATES_WINDOW });
        const best = pickChat(updates, username);
        if (!best) {
            die('no private /start message from @' + normalizeUsername(username) + ' among the newest ' + UPDATES_WINDOW +
                ' updates. Open the bot in Telegram from that account, send /start, then rerun this workflow within 24 hours.');
        }
        console.log('::add-mask::' + best.chatId);
        fs.writeFileSync(out, String(best.chatId), { mode: 0o600 });
        console.log('chat: newest private /start from the owner at ' + new Date(best.date * 1000).toISOString());
    },
    async 'worker-url'(name) {
        if (!name) die('usage: worker-url NAME');
        const data = await cf('GET', '/accounts/' + env('CLOUDFLARE_ACCOUNT_ID') + '/workers/subdomain');
        if (!data.result || !data.result.subdomain) die('the account has no workers.dev subdomain; open Workers & Pages once in the dashboard');
        console.log(workerUrl(name, data.result.subdomain));
    },
    async smoke(url) {
        if (!/^https:\/\/[^/?#]+$/.test(url || '')) die('usage: smoke https://<worker>.<subdomain>.workers.dev');
        const endpoint = url + '/report';
        let notConfigured = false;
        for (let i = 1; i <= 12; i++) {
            try {
                const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
                const data = await res.json().catch(() => null);
                if (res.status === 400 && data && data.error === 'bad_schema') { console.log('relay answers: 400 bad_schema (as expected)'); return; }
                // new secrets take a few seconds to reach every Cloudflare location: keep trying
                notConfigured = res.status === 503 && !!data && data.error === 'not_configured';
                console.log('attempt ' + i + ': HTTP ' + res.status + ', waiting');
            } catch (e) { console.log('attempt ' + i + ': not reachable yet, waiting'); }
            await new Promise(r => setTimeout(r, 10000));
        }
        die(notConfigured ? 'relay still says not_configured: secrets or the REPORT_GATE binding missing' : 'relay did not answer as expected');
    },
    async 'send-test'(chatFile) {
        if (!chatFile) die('usage: send-test CHAT_FILE');
        const chatId = fs.readFileSync(chatFile, 'utf8').trim();
        await tg('sendMessage', { chat_id: chatId, text: TEST_TEXT });
        console.log('test message sent');
    }
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
    const cmd = commands[process.argv[2]];
    if (!cmd) die('commands: ' + Object.keys(commands).join(', '));
    cmd.apply(null, process.argv.slice(3)).catch(e => die(e && e.message ? e.message : 'failed'));
}
