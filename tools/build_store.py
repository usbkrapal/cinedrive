# SPDX-License-Identifier: MIT
"""Build the CINEDRIVE app package in MGU Store's unprivileged Python build (mgu-repo.json).

Adapted from mgu-lampa tools/build_store.py (MIT, ours), itself a fork of pllanaio/mgu-browser
tools/build_store.py (MIT, Copyright (c) 2026 Leon Pllana and contributors; THIRD_PARTY_NOTICES.md).
Changes: the flat app folder of ADR-0010 (a Python port of tools/app_bundle.js, checked against it by
test/build_store.test.js), no kit patches, identity from services/supervisor/identity.json.

The Store supplies oap-sdk from the owner's donor app. Only the pinned public idrive7-apps kit is
downloaded and verified by SHA-256 (ADR-0010); no BMW SDK and no content is downloaded or bundled.
Exactly one <id>@<version>.tgz is written to MGU_OUT. The Core/player tool (cinedrive-d) is built
separately by release/build.py.

Store invocation:
    python3 tools/build_store.py --app {id} --version {version} --source {dir}
Release / local (no donor SDK; oap-sdk is left out of the package and supplied on install):
    MGU_OUT=out python3 tools/build_store.py --app cinedrive --version 0.1.0 --source apps/cinedrive --release-package
Development: --kit-dir .kit uses the tree tools/fetch_kit.py verified; CINEDRIVE_KIT_ARCHIVE=<file>
uses an offline copy of the archive (same mandatory hash).
Python 3.6 compatible.
"""
import argparse
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
KIT_COMMIT = '9b5e9cf8a49399939d51d3458fb29b6a3cec8346'
KIT_SHA256 = '153634148de77dfa88b21a3c7d9c1afd6d27ad528f932f79f98666e02dfeb150'
KIT_URL = 'https://codeload.github.com/cauliflowermossgrape/idrive7-apps/tar.gz/' + KIT_COMMIT
ARCHIVE_LIMIT = 64 * 1024 * 1024
TREE_LIMIT = 32 * 1024 * 1024
REQUIRE_RE = re.compile(r"""\brequire\(\s*(['"])([^'"\n]+)\1\s*\)""")


# ---------------------------------------------------------------- kit (as tools/fetch_kit.py)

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
                raise RuntimeError('Public kit archive exceeds build budget')
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != KIT_SHA256:
        raise RuntimeError('Public kit archive checksum differs; refusing to execute it')


def extract_kit(archive, destination):
    prefix = 'idrive7-apps-' + KIT_COMMIT + '/'
    size = count = 0
    with tarfile.open(str(archive), 'r:gz') as package:
        for member in package:
            if not member.name.startswith(prefix):
                continue
            name = member.name[len(prefix):]
            if not (name.startswith('kit/') or name == 'LICENSE'):
                continue
            parts = PurePosixPath(name)
            if parts.is_absolute() or '..' in parts.parts or '\\' in name:
                raise RuntimeError('Unsafe public kit path')
            if member.isdir():
                continue
            if not member.isfile() or member.size > 16 * 1024 * 1024:
                raise RuntimeError('Unsupported public kit entry')
            size += member.size
            count += 1
            if size > TREE_LIMIT or count > 4096:
                raise RuntimeError('Public kit exceeds build budget')
            target = destination.joinpath(*parts.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with package.extractfile(member) as source, target.open('xb') as output:
                shutil.copyfileobj(source, output, 128 * 1024)


def copy_kit_tree(kit_dir, destination):
    """Development only: a kit tree that tools/fetch_kit.py verified."""
    kit_dir = Path(kit_dir).resolve()
    marker = kit_dir / 'KIT_COMMIT'
    if not marker.is_file() or marker.read_text(encoding='utf-8').strip() != KIT_COMMIT:
        raise SystemExit('--kit-dir needs a tree from tools/fetch_kit.py for kit ' + KIT_COMMIT[:7])
    if not (kit_dir / 'kit' / 'runtime' / 'mgu.js').is_file() or not (kit_dir / 'LICENSE').is_file():
        raise SystemExit('--kit-dir lacks kit/runtime/mgu.js or LICENSE')
    size = count = 0
    for entry in sorted((kit_dir / 'kit').rglob('*')):
        if entry.is_symlink():
            raise RuntimeError('Symlink in development kit tree')
        if entry.is_dir():
            continue
        size += entry.stat().st_size
        count += 1
        if size > TREE_LIMIT or count > 4096:
            raise RuntimeError('Development kit tree exceeds build budget')
        target = destination / entry.relative_to(kit_dir)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(str(entry), str(target))
    shutil.copyfile(str(kit_dir / 'LICENSE'), str(destination / 'LICENSE'))


# ---------------------------------------------------------------- flat app folder (tools/app_bundle.js)

def _commented(source, index):
    start = source.rfind('\n', 0, index) + 1
    prefix = source[start:index]
    return '//' in prefix or re.match(r'^\s*\*', prefix) is not None


def _resolve(from_file, spec):
    base = Path(os.path.normpath(str(from_file.parent / spec)))
    for candidate in (base, Path(str(base) + '.js'), Path(str(base) + '.json'), base / 'index.js'):
        if candidate.is_file():
            return candidate
    return None


def collect(app_id, root=ROOT):
    """Staged name -> (source path, bytes); same rules and output as tools/app_bundle.js collect()."""
    app_dir, pkg_dir = root / 'apps' / app_id, root / 'packages'
    if not (app_dir / 'app.json').is_file() or not (app_dir / 'main.js').is_file():
        raise SystemExit('missing apps/' + app_id + '/app.json or main.js')
    out, by_source, queue = {}, {}, []

    def rel(path):
        return Path(os.path.relpath(str(path), str(root))).as_posix()

    def staged_name(path):
        if path.name == 'index.js' and path.parent != app_dir:
            return path.parent.name + '.js'
        if path.suffix == '.json':
            return path.name + '.js'
        return path.name

    def add(path, raw):
        if path in by_source:
            return by_source[path]
        name = path.name if raw else staged_name(path)
        if name == 'app.js':
            raise SystemExit(rel(path) + ': the staged name app.js is reserved')
        if name in out:
            raise SystemExit('module name collision in the flat app folder: ' + name + ' (' + rel(out[name][0]) + ', ' + rel(path) + ')')
        out[name] = [path, None]
        by_source[path] = name
        if raw:
            out[name][1] = path.read_bytes()
        elif path.suffix == '.json':
            data = json.loads(path.read_text(encoding='utf-8'))
            out[name][1] = ('// generated by tools/app_bundle.js from ' + rel(path) + '\nmodule.exports = ' +
                            json.dumps(data, separators=(',', ':'), ensure_ascii=False) + ';\n').encode('utf-8')
        else:
            queue.append(path)
        return name

    def allowed(path):
        inside = path.parent == app_dir or str(path).startswith(str(pkg_dir) + os.sep)
        return inside and not ({'test', 'fixtures', 'node_modules'} & set(PurePosixPath(rel(path)).parts))

    add(app_dir / 'app.json', True)
    if (app_dir / 'icon.png').is_file():
        add(app_dir / 'icon.png', True)
    for name in sorted(n for n in os.listdir(str(app_dir)) if n.endswith('.js')):
        add(app_dir / name, False)
    while queue:
        file = queue.pop(0)
        source = file.read_text(encoding='utf-8')
        pieces, last = [], 0
        for match in REQUIRE_RE.finditer(source):
            quote, spec = match.group(1), match.group(2)
            if _commented(source, match.start()) or not re.match(r'\.\.?/', spec) or spec.startswith('./kit/'):
                continue
            target = _resolve(file, spec)
            if target is None:
                raise SystemExit(rel(file) + ': cannot resolve require(' + quote + spec + quote + ')')
            if not allowed(target):
                raise SystemExit(rel(file) + ': require(' + quote + spec + quote + ') leaves apps/<id>/ and packages/: ' + rel(target))
            flat = './' + re.sub(r'\.js$', '', add(target, False))
            if flat != spec:
                pieces.append(source[last:match.start()])
                pieces.append('require(' + quote + flat + quote + ')')
                last = match.end()
        pieces.append(source[last:])
        out[by_source[file]][1] = ''.join(pieces).encode('utf-8')
    return {name: (value[0], value[1]) for name, value in out.items()}


def stage_app(app_id, target):
    target.mkdir(parents=True)
    staged = collect(app_id)
    for name, (_, body) in sorted(staged.items()):
        (target / name).write_bytes(body)
    return staged


# ---------------------------------------------------------------- package

def write_tgz(package, artifact):
    with artifact.open('wb') as raw, gzip.GzipFile(fileobj=raw, filename='', mode='wb', mtime=0) as zipped, \
            tarfile.open(fileobj=zipped, mode='w', format=tarfile.USTAR_FORMAT) as result:
        for entry in sorted(package.rglob('*'), key=lambda item: item.relative_to(package).as_posix()):
            if entry.is_symlink():
                raise RuntimeError('Symlink in app package')
            if not entry.is_file():
                continue
            item = tarfile.TarInfo(entry.relative_to(package).as_posix())
            item.size = entry.stat().st_size
            item.uid = item.gid = item.mtime = 0
            item.uname = item.gname = ''
            item.mode = 0o644
            with entry.open('rb') as source:
                result.addfile(item, source)


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--app', required=True)
    parser.add_argument('--version', required=True)
    parser.add_argument('--source', required=True)
    parser.add_argument('--release-package', action='store_true', help='Build without a donor and omit oap-sdk; the Store supplies it on install')
    parser.add_argument('--kit-dir', help='Development only: a kit tree verified by tools/fetch_kit.py (e.g. .kit)')
    args = parser.parse_args()
    if hasattr(os, 'geteuid') and os.geteuid() == 0:
        raise SystemExit('Run the Store build as an unprivileged user')
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', args.app):
        raise SystemExit('Invalid app id')
    if not re.fullmatch(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)', args.version):
        raise SystemExit('Invalid app version')
    identity = read_json(ROOT / 'services' / 'supervisor' / 'identity.json')
    if identity.get('appId') != args.app:
        raise SystemExit('App id differs from services/supervisor/identity.json appId')
    source = (ROOT / args.source).resolve()
    if source.parent != ROOT / 'apps' or (ROOT / args.source).is_symlink() or source.name != args.app:
        raise SystemExit('Expected the app folder apps/' + args.app)
    spec = read_json(source / 'app.json')
    if spec.get('id') != args.app or spec.get('version') != args.version:
        raise SystemExit('Store identity differs from app.json')
    requires = read_json(ROOT / 'mgu-repo.json').get('apps', {}).get('requires', {})
    if requires.get(identity['toolId']) != args.version:
        raise SystemExit('mgu-repo.json apps.requires must name ' + identity['toolId'] + ' ' + args.version)
    sdk = ROOT / 'oap-sdk'
    if not args.release_package and not all((sdk / name).is_file() for name in ('index.js', 'package.json')):
        raise SystemExit('MGU Store must supply the local donor SDK with build.sdk')
    if not os.environ.get('MGU_OUT'):
        raise SystemExit('MGU_OUT must name the Store output folder')
    output = Path(os.environ['MGU_OUT']).resolve()
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise SystemExit('MGU_OUT must be empty')
    with tempfile.TemporaryDirectory(prefix='cinedrive-store-') as temporary:
        work = Path(temporary)
        if args.release_package:
            sdk = work / 'sdk-placeholder'
            sdk.mkdir()
            (sdk / 'index.js').write_text('/* Build placeholder; never shipped. */\n', encoding='utf-8')
            (sdk / 'package.json').write_text('{"name":"oap-sdk","version":"0.0.0"}\n', encoding='utf-8')
        if args.kit_dir:
            copy_kit_tree(args.kit_dir, work)
        else:
            archive = work / 'kit.tar.gz'
            kit_archive(archive)
            extract_kit(archive, work)
            archive.unlink()
        target = work / 'apps' / args.app
        stage_app(args.app, target)
        tool = work / 'kit' / 'tools' / 'build.py'
        sys.path.insert(0, str(tool.parent))
        module_spec = importlib.util.spec_from_file_location('store_mgu_build', str(tool))
        build = importlib.util.module_from_spec(module_spec)
        module_spec.loader.exec_module(build)
        build.SDK = str(sdk)
        build.APPS = str(target.parent)
        build.DIST = str(work / 'dist')
        build.build(args.app)
        package = work / 'dist' / args.app / 'source'
        manifest = package / 'package.json'
        metadata = json.loads(manifest.read_text(encoding='utf-8'))
        metadata['mguHmi'] = ['ID7']
        metadata['license'] = 'MIT'
        metadata['mguRequires'] = requires
        manifest.write_text(json.dumps(metadata, indent=2) + '\n', encoding='utf-8')
        if args.release_package:
            shutil.rmtree(str(package / 'node_modules' / 'oap-sdk'))
            node_modules = package / 'node_modules'
            if node_modules.is_dir() and not any(node_modules.iterdir()):
                node_modules.rmdir()
        shutil.copyfile(str(work / 'LICENSE'), str(package / 'javascript' / 'kit' / 'LICENSE.idrive7-apps'))
        for name in ('LICENSE', 'THIRD_PARTY_NOTICES.md'):
            shutil.copyfile(str(ROOT / name), str(package / name))
        (package / 'licenses').mkdir()
        for entry in sorted((ROOT / 'licenses').glob('*.txt')):
            shutil.copyfile(str(entry), str(package / 'licenses' / entry.name))
        artifact = output / (args.app + '@' + args.version + '.tgz')
        write_tgz(package, artifact)
        print('Store app package: ' + artifact.name)


if __name__ == '__main__':
    main()
