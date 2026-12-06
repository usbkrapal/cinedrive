// SPDX-License-Identifier: MIT
'use strict';
// Test helper: a throwaway self-signed certificate for 127.0.0.1, generated at test time with the
// openssl CLI into an OS temp dir (nothing is committed). Returns null when openssl is missing,
// so TLS tests skip instead of failing. Works with OpenSSL 1.0.2 (node:8.16.2-slim) and 3.x.
const cp = require('child_process'), fs = require('fs'), path = require('path');
const tmp = require('../../../test/lib/tmp');

const CONFIG_LINES = [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3',
    'prompt = no',
    '[dn]',
    'CN = 127.0.0.1',
    'O = cinedrive fake test server',
    '[v3]',
    'subjectAltName = IP:127.0.0.1@DNS@',
    'basicConstraints = critical,CA:TRUE',
    'keyUsage = digitalSignature,keyEncipherment,keyCertSign',
    'extendedKeyUsage = serverAuth',
    ''
];

/**
 * @param {string[]} [dnsNames] extra DNS names in subjectAltName (FIXTURE names such as fake-tls.test)
 * @returns {?{key: Buffer, cert: Buffer, dir: string}}
 */
function makeFakeCert(dnsNames) {
    const extra = (dnsNames || []).filter(n => /^[a-z0-9.-]+$/.test(n)).map(n => ',DNS:' + n).join('');
    const CONFIG = CONFIG_LINES.join('\n').replace('@DNS@', extra);
    const dir = tmp.mkdtemp('cinedrive-fake-tls-');
    const cfg = path.join(dir, 'fake.cnf'), key = path.join(dir, 'fake_key.pem'), cert = path.join(dir, 'fake_cert.pem');
    fs.writeFileSync(cfg, CONFIG);
    const r = cp.spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
        '-keyout', key, '-out', cert, '-config', cfg], { encoding: 'utf8' });
    if (r.error || r.status !== 0) { tmp.rmrf(dir); return null; }
    const out = { key: fs.readFileSync(key), cert: fs.readFileSync(cert), dir: dir };
    return out;
}

module.exports = { makeFakeCert: makeFakeCert };
