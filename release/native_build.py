# SPDX-License-Identifier: MIT
"""Compile the native files of the cinedrive-d tool on the builder (Ubuntu 18.04, glibc 2.27).

    bin/cinedrive-launch                     native/launcher/cinedrive_launch.c, static
    services/cinedrive-core/peer_uid.node    native/peer_uid/peer_uid.c, N-API 3, Node 8.16.2 headers

Run inside the builder image (native/docker/Dockerfile) through release/docker_build.sh:

    python3 release/native_build.py --out /out [--node-include /opt/node-v8.16.2/include/node]

Writes the files plus native-provenance.json (sources, flags, compiler, glibc, sha256, ELF audit).
Adapted from mgu-lampa release/native_build.py (MIT, ours; derived from pllanaio/mgu-browser, MIT):
the musl sysroot is replaced by a static glibc 2.27 link, the audit is release/elf_audit.py.
Python 3.6 compatible. Never touches a head unit.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import elf_audit  # noqa: E402

COMMON = ['-O2', '-Wall', '-Wextra', '-Werror', '-std=gnu11', '-fstack-protector-strong', '-D_FORTIFY_SOURCE=2']
OUTPUTS = {
    'bin/cinedrive-launch': ('native/launcher/cinedrive_launch.c', 'static'),
    'services/cinedrive-core/peer_uid.node': ('native/peer_uid/peer_uid.c', 'napi'),
}


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def run(args):
    return subprocess.check_output([str(a) for a in args], stderr=subprocess.STDOUT).decode('utf-8', 'replace').strip()


def check_paths_header():
    """native/launcher/paths.h must name the sha256 of the current identity.json (tools/gen_paths.js)."""
    identity = sha(ROOT / 'services/supervisor/identity.json')
    header = (ROOT / 'native/launcher/paths.h').read_text()
    if ('identity.json sha256 ' + identity) not in header:
        raise SystemExit('native/launcher/paths.h is stale: run node tools/gen_paths.js')
    return identity


def node_headers_version(include):
    text = (Path(include) / 'node_version.h').read_text()
    parts = []
    for name in ('NODE_MAJOR_VERSION', 'NODE_MINOR_VERSION', 'NODE_PATCH_VERSION'):
        line = next(l for l in text.splitlines() if l.startswith('#define ' + name + ' '))
        parts.append(line.split()[2])
    return '.'.join(parts)


def build(out, include):
    out = Path(out).resolve()
    if out.exists() and any(out.iterdir()):
        raise SystemExit('--out must be empty')
    identity = check_paths_header()
    node_version = node_headers_version(include)
    if node_version != '8.16.2':
        raise SystemExit('Node 8.16.2 headers required, found ' + node_version)
    records = {}
    for name, (source, kind) in sorted(OUTPUTS.items()):
        target = out / name
        target.parent.mkdir(parents=True, exist_ok=True)
        if kind == 'static':
            flags = COMMON + ['-static', '-s', '-I' + str(ROOT / 'native/launcher')]
        else:
            flags = COMMON + ['-shared', '-fPIC', '-s', '-DNAPI_VERSION=3', '-I' + str(include)]
        run(['gcc'] + flags + [ROOT / source, '-o', target])
        target.chmod(0o755 if kind == 'static' else 0o644)
        record = elf_audit.audit(str(target), kind)
        record.update({'source': source, 'sourceSha256': sha(ROOT / source),
                       'flags': [f.replace(str(ROOT), '.').replace(str(include), '<node-8.16.2-include>') for f in flags]})
        records[name] = record
    provenance = {
        'schema': 1,
        'builder': {'os': _os_release(), 'compiler': run(['gcc', '--version']).splitlines()[0],
                    'glibc': run(['ldd', '--version']).splitlines()[0], 'nodeHeaders': node_version},
        'identitySha256': identity,
        'pathsHSha256': sha(ROOT / 'native/launcher/paths.h'),
        'files': records,
    }
    (out / 'native-provenance.json').write_text(json.dumps(provenance, indent=2, sort_keys=True) + '\n')
    print(json.dumps({n: {'sha256': r['sha256'], 'size': r['size']} for n, r in records.items()}, indent=2))
    return provenance


def _os_release():
    try:
        for line in Path('/etc/os-release').read_text().splitlines():
            if line.startswith('PRETTY_NAME='):
                return line.split('=', 1)[1].strip('"')
    except OSError:
        pass
    return 'unknown'


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', required=True)
    parser.add_argument('--node-include', default='/opt/node-v8.16.2/include/node')
    args = parser.parse_args()
    if sys.platform != 'linux' or os.uname().machine != 'x86_64':
        raise SystemExit('Linux x86-64 builder required (use release/docker_build.sh)')
    build(args.out, args.node_include)


if __name__ == '__main__':
    main()
