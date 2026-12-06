# SPDX-License-Identifier: MIT
"""Download and verify the pinned public idrive7-apps kit into .kit/ (development only).

Adapted from mgu-lampa tools/fetch_kit.py (MIT, ours). The kit commit and archive
hash are the ones mgu-lampa and MGU Browser 0.16.1 pin (see docs/adr/0010-kit-pin-and-layout.md).
Unlike mgu-lampa, the kit is used unpatched here: CINEDRIVE has no browser shutdown
handler. Development-only patches are applied to a copy in .dev/ by dev/emu.js.

Usage: python3 tools/fetch_kit.py [--force] [--dest DIR]
Environment: CINEDRIVE_KIT_ARCHIVE=/path/to/archive.tar.gz for offline use (the same
mandatory SHA-256 check applies).
Result: .kit/kit/..., .kit/LICENSE, .kit/KIT_COMMIT
"""
import argparse
import hashlib
import os
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
KIT_COMMIT = '9b5e9cf8a49399939d51d3458fb29b6a3cec8346'
KIT_SHA256 = '153634148de77dfa88b21a3c7d9c1afd6d27ad528f932f79f98666e02dfeb150'
KIT_URL = 'https://codeload.github.com/cauliflowermossgrape/idrive7-apps/tar.gz/' + KIT_COMMIT
ARCHIVE_LIMIT = 64 * 1024 * 1024
TREE_LIMIT = 32 * 1024 * 1024


def kit_archive(destination):
    local = os.environ.get('CINEDRIVE_KIT_ARCHIVE')
    source = open(local, 'rb') if local else urllib.request.urlopen(KIT_URL, timeout=40)
    total = 0
    digest = hashlib.sha256()
    with source, destination.open('xb') as output:
        while True:
            chunk = source.read(128 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > ARCHIVE_LIMIT:
                raise RuntimeError('kit archive exceeds budget')
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != KIT_SHA256:
        raise RuntimeError('kit archive checksum differs (' + digest.hexdigest() + '); refusing to use it')


def extract_kit(archive, destination):
    prefix = 'idrive7-apps-' + KIT_COMMIT + '/'
    size = count = 0
    with tarfile.open(archive, 'r:gz') as package:
        for member in package:
            if not member.name.startswith(prefix):
                continue
            name = member.name[len(prefix):]
            if not (name.startswith('kit/') or name == 'LICENSE'):
                continue
            parts = PurePosixPath(name)
            if parts.is_absolute() or '..' in parts.parts or '\\' in name:
                raise RuntimeError('unsafe kit path: ' + name)
            if member.isdir():
                continue
            if not member.isfile() or member.size > 16 * 1024 * 1024:
                raise RuntimeError('unsupported kit entry: ' + name)
            size += member.size
            count += 1
            if size > TREE_LIMIT or count > 4096:
                raise RuntimeError('kit exceeds budget')
            target = destination.joinpath(*parts.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with package.extractfile(member) as source, target.open('xb') as output:
                shutil.copyfileobj(source, output, 128 * 1024)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--force', action='store_true', help='replace an existing kit directory')
    parser.add_argument('--dest', default=str(ROOT / '.kit'))
    args = parser.parse_args()
    dest = Path(args.dest).resolve()
    marker = dest / 'KIT_COMMIT'
    if dest.exists() and not args.force:
        if marker.is_file() and marker.read_text(encoding='utf-8').strip() == KIT_COMMIT:
            print('kit already present: ' + str(dest))
            return
        raise SystemExit(str(dest) + ' exists with another kit; use --force')
    with tempfile.TemporaryDirectory(prefix='cinedrive-kit-') as temporary:
        work = Path(temporary)
        archive = work / 'kit.tar.gz'
        kit_archive(archive)
        tree = work / 'tree'
        tree.mkdir()
        extract_kit(archive, tree)
        if not (tree / 'kit' / 'runtime' / 'mgu.js').is_file() or not (tree / 'LICENSE').is_file():
            raise RuntimeError('kit archive lacks kit/runtime/mgu.js or LICENSE')
        (tree / 'KIT_COMMIT').write_text(KIT_COMMIT + '\n', encoding='utf-8')
        if dest.exists():
            shutil.rmtree(dest)
        shutil.move(str(tree), str(dest))
    print('kit ' + KIT_COMMIT[:7] + ' verified (sha256 ' + KIT_SHA256[:12] + '...) into ' + str(dest))


if __name__ == '__main__':
    main()
