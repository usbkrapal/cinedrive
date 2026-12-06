// SPDX-License-Identifier: MIT
'use strict';
// TEST-ONLY transport over Node's http module with the contract of packages/networking/http.js:
//   request({method, url, headers, body, timeoutMs, maxBytes, signal}) → {status, headers, body: Buffer}
//   rejects with err.code in ETIMEDOUT | ECANCELED | ETOOBIG | ENET | EHTTP.
// It does not follow redirects. Loopback http only (tests never touch the network).
const http = require('http');
const url = require('url');

function fail(code, msg) { const e = new Error(msg || code); e.code = code; return e; }

/**
 * @param {{onRequest?: function(Object): void, map?: Object<string, string>}} [opts]
 *   onRequest sees every outgoing request (for leak checks); map rewrites an origin to a loopback mock
 *   origin (e.g. {'https://tmdb.fixture.invalid': 'http://127.0.0.1:1234'}) so clients that require
 *   HTTPS bases can be tested without TLS.
 */
function createNodeHttpAdapter(opts) {
    const seen = [];
    function request(o) {
        seen.push({ method: o.method, url: o.url, headers: o.headers });
        if (opts && opts.onRequest) opts.onRequest(o);
        return new Promise((resolve, reject) => {
            let u;
            let target = o.url;
            const map = (opts && opts.map) || {};
            Object.keys(map).forEach(from => { if (target.indexOf(from + '/') === 0) target = map[from] + target.slice(from.length); });
            try { u = new url.URL(target); } catch (e) { reject(fail('EHTTP', 'bad url')); return; }
            if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost')) {
                reject(fail('ENET', 'test adapter: loopback http only'));
                return;
            }
            if (o.signal && o.signal.aborted) { reject(fail('ECANCELED')); return; }
            let done = false, timer = null, onAbort = null;
            const finish = (err, val) => {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                if (o.signal && onAbort) o.signal.removeEventListener('abort', onAbort);
                if (err) { try { req.abort(); } catch (e) { /* ignore */ } reject(err); } else resolve(val);
            };
            const headers = {};
            Object.keys(o.headers || {}).forEach(k => { if (o.headers[k] !== undefined) headers[k] = o.headers[k]; });
            const body = o.body === undefined || o.body === null ? null : Buffer.isBuffer(o.body) ? o.body : Buffer.from(String(o.body));
            if (body) headers['Content-Length'] = body.length;
            const req = http.request({ method: o.method || 'GET', hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: headers }, res => {
                const chunks = [];
                let size = 0;
                const max = o.maxBytes || Infinity;
                res.on('data', c => {
                    size += c.length;
                    if (size > max) { finish(fail('ETOOBIG')); res.destroy(); return; }
                    chunks.push(c);
                });
                res.on('end', () => finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
                res.on('error', () => finish(fail('ENET')));
            });
            req.on('error', () => finish(fail('ENET')));
            if (o.timeoutMs) timer = setTimeout(() => finish(fail('ETIMEDOUT')), o.timeoutMs);
            if (o.signal) {
                onAbort = () => finish(fail('ECANCELED'));
                o.signal.addEventListener('abort', onAbort);
            }
            req.end(body || undefined);
        });
    }
    return { request: request, seen: seen };
}

module.exports = { createNodeHttpAdapter: createNodeHttpAdapter };
