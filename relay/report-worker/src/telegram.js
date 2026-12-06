// SPDX-License-Identifier: MIT
// Telegram Bot API calls of the relay: one sendDocument (multipart) per report, with a short HTML
// caption and the whole report as a .json file. The bot token is part of the request URL, so no URL,
// request or Telegram error text is ever logged or returned to the client.

export const API_BASE = 'https://api.telegram.org';
export const CAPTION_MAX = 1024;   // Telegram caption limit (characters after entity parsing)

export function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** One line of plain text: control characters become spaces, cut to n characters with an ellipsis. */
export function clip(s, n) {
    const t = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

const ORIGIN_RU = { sources: 'источники', player: 'плеер', settings: 'настройки', diagnostics: 'диагностика' };

/** Short caption: version, error, time. Every value is clipped first, then escaped. */
export function buildCaption(report, redactions) {
    const v = report.versions || {}, e = report.error;
    const line = (label, value, n) => label + escapeHtml(clip(value, n));
    const parts = [
        '<b>CINEDRIVE</b> ' + escapeHtml(clip(v.app || '?', 32)) +
            ' (core ' + escapeHtml(clip(v.core, 32)) + ', player ' + escapeHtml(clip(v.player || '?', 32)) +
            ', ' + escapeHtml(clip(v.platform || '?', 16)) + ')',
        line('Откуда: ', ORIGIN_RU[report.origin] || report.origin, 20)
    ];
    if (e) {
        parts.push('Ошибка: <code>' + escapeHtml(clip(e.code, 64)) + '</code>' + (e.cause ? ' / ' + escapeHtml(clip(e.cause, 80)) : ''));
        if (e.message) parts.push(line('Текст: ', e.message, 200));
        if (e.screen || e.operation) parts.push(line('Экран: ', (e.screen || '-') + ' / ' + (e.operation || '-'), 100));
        if (e.title) parts.push(line('Что: ', e.title, 120));
        parts.push(line('Время ошибки: ', e.at || '-', 40));
    } else {
        parts.push('Без ошибки (отчёт из диагностики)');
    }
    parts.push(line('Отчёт: ', report.createdAt, 40));
    parts.push('ID: <code>' + escapeHtml(report.reportId) + '</code>');
    if (redactions > 0) parts.push('Реле скрыло фрагментов: ' + redactions);
    if (report.truncated) parts.push('Логи обрезаны приложением');
    let out = parts.join('\n');
    // All values are clipped, so this cannot trigger in practice; kept so a schema change cannot exceed the limit.
    if (out.length > CAPTION_MAX) out = parts.slice(0, 3).join('\n');
    return out;
}

/**
 * Sends the document. Resolves {ok: true, messageId} or {ok: false, status} (never Telegram's text).
 * @param {{fetch: Function, token: string, chatId: string, caption: string, json: string, filename: string, timeoutMs?: number}} a
 */
export async function sendDocument(a) {
    const form = new FormData();
    form.append('chat_id', String(a.chatId));
    form.append('caption', a.caption);
    form.append('parse_mode', 'HTML');
    form.append('document', new Blob([a.json], { type: 'application/json' }), a.filename);
    return call(a.fetch, a.token, 'sendDocument', form, a.timeoutMs);
}

async function call(fetchFn, token, method, body, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs || 15000);
    try {
        const res = await fetchFn(API_BASE + '/bot' + token + '/' + method, { method: 'POST', body: body, signal: ctl.signal });
        let data = null;
        try { data = await res.json(); } catch (e) { data = null; }
        if (res.ok && data && data.ok === true) return { ok: true, messageId: data.result && data.result.message_id };
        return { ok: false, status: res.status };
    } catch (e) {
        return { ok: false, status: 0 };
    } finally {
        clearTimeout(timer);
    }
}
