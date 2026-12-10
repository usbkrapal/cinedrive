# SPDX-License-Identifier: MIT
"""Build the cinedrive-d Store tool package (cinedrive-d@<version>.tgz).

    python3 release/build.py --out build/release --native build/native --player PATH
    python3 release/build.py --out build/release --native build/native --dry-run     # no player yet
    python3 release/build.py --out DIR --fake-native --dry-run                      # packaging tests

Inputs:
  --native DIR   output of release/docker_build.sh (bin/cinedrive-launch,
                 services/cinedrive-core/peer_uid.node, native-provenance.json); hashes are checked
                 against the provenance and every ELF is audited again (release/elf_audit.py)
  --player FILE  the release build of cinedrive-playerd (player area; glibc <= 2.27 or static,
                 audited as 'program'). Required unless --dry-run.
  --fake-native  FIXTURE placeholders instead of native files (tests only, never publishable)
  TMDB_API_KEY   (environment) the build's own TMDB v3 key (ADR-0026), from the GitHub Actions secret
                 of the same name. Required unless --dry-run: a release without it fails. Written only
                 into this tool package as files/services/cinedrive-core/tmdb_builtin_key.json, never
                 into the app package, never printed, never in provenance (only "present").
  CINEDRIVE_REPORT_URL (environment, optional) the owner's error-report relay (ADR-0028), from the
                 GitHub repository VARIABLE of the same name (not a secret: it is only the address of the
                 relay, which holds the Telegram credentials itself). Must be an https URL without
                 userinfo, query or fragment. Written into this tool package only as
                 files/services/cinedrive-core/report_relay.json {"schema":1,"url":...}. Empty or unset:
                 no file, the app shows «Отправка отчётов не настроена» (not an error).

Writes into --out (must be empty): the tool .tgz, tool-provenance.json and components.json (the
catalog row of the tool). release/publish.py turns them into catalog.json + SHA256SUMS and refuses
dry-run, fake-native or player-less builds.

Package layout (component.json per MGU_COMPATIBILITY section 10.4, mgu-deploy installs files/ into
/var/opt/cinedrive-d/versions/<v>/ with current -> it, INFERRED): component.json, units/, files/
with services/supervisor (root supervisor + Store hooks), services/cinedrive-core + the packages/
modules it requires (closure of literal requires), bin/, check.sh, licences.

Adapted from mgu-lampa release/build.py (MIT, ours; derived from pllanaio/mgu-browser, MIT):
deterministic archive (sorted regular files, modes 0644/0755, uid/gid/mtime 0, gzip mtime 0),
component.json with files[] sha256/mode. Never tags, pushes or uploads. Python 3.6 compatible.
"""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import elf_audit  # noqa: E402

TITLE = 'CINEDRIVE — сервис (Core + плеер)'
DESCRIPTION = ('Фоновый сервис приложения CINEDRIVE: каталог TMDB, поиск источников и плеер. '
               'Экспериментальная версия. Ключ TMDB для каталога встроен; контент, парсеры и серверы не входят: '
               'их указывает пользователь.')
# Store platform floors (MGU_COMPATIBILITY section 0 "Version floors"; ML release/build.py REQUIRES).
TOOL_REQUIRES = {'mgu-uplink': '0.7.3', 'mgu-deploy': '0.7.17'}
SUPERVISOR_FILES = ('identity.json', 'identity.js', 'setup.js', 'supervisor.js', 'activate.js', 'check.js')
ENTRIES = ('services/cinedrive-core/main.js', 'services/cinedrive-core/relay_main.js') + tuple('services/supervisor/' + n for n in SUPERVISOR_FILES if n.endswith('.js'))
NATIVE_FILES = {'bin/cinedrive-launch': 'static', 'services/cinedrive-core/peer_uid.node': 'napi'}
PLAYER = 'bin/cinedrive-playerd'
EXECUTABLES = {'bin/cinedrive-launch', PLAYER, 'check.sh'}
REQUIRE_RE = re.compile(r"""\brequire\(\s*(['"])([^'"\n]+)\1\s*\)""")
SEMVER = re.compile(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)')
# ADR-0026: the built-in TMDB key (read by services/cinedrive-core/main.js via
# packages/core/builtin_tmdb_key.js). Mode 0644 like every payload file: the package is installed by
# root and only modes travel in component.json, so a Core-only mode would make it unreadable for Core;
# the same bytes are in the public release asset anyway (ADR-0026 "Risks").
TMDB_KEY_ENV = 'TMDB_API_KEY'
TMDB_KEY_FILE = 'services/cinedrive-core/tmdb_builtin_key.json'
TMDB_V3_KEY = re.compile(r'[0-9a-fA-F]{32}')
# ADR-0028: the error-report relay address (read by packages/core/report_relay.js)
REPORT_URL_ENV = 'CINEDRIVE_REPORT_URL'
REPORT_URL_FILE = 'services/cinedrive-core/report_relay.json'
# origin only: Core appends '/report' itself. A trailing '/report' (or '/') is tolerated and removed;
# any other path would make Core POST to <path>/report, which the relay answers with 404.
REPORT_URL = re.compile(r'https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/report)?/?')


def sha(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def identity():
    return json.loads((ROOT / 'services/supervisor/identity.json').read_text(encoding='utf-8'))


def package_version():
    return json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']


def component_metadata(version, ident=None):
    """component.json without files[] (MGU_COMPATIBILITY section 10.4, ADR-0024)."""
    ident = ident or identity()
    unit = ident['unit']
    return {
        'id': ident['toolId'], 'kind': 'tool', 'version': version,
        'title': TITLE, 'description': DESCRIPTION, 'license': 'MIT', 'mguHmi': ['ID7'],
        'internet': True, 'uids': [ident['coreUid'], ident['playerUid']],
        'requires': dict(TOOL_REQUIRES),
        'units': [{'name': unit}],
        'enable': [{'unit': unit, 'target': 'multi-user.target'}],
        'recmgr': [unit[:-len('.service')]],
        'crashNames': ['cinedrive-launch', 'cinedrive-playerd'],
        'restart': [unit],
        'activate': ['node', 'services/supervisor/activate.js'],
        'check': ['check.sh'],
        'uninstallable': True,
    }


def _commented(source, index):
    start = source.rfind('\n', 0, index) + 1
    prefix = source[start:index]
    return '//' in prefix or re.match(r'^\s*\*', prefix) is not None


def _resolve(from_file, spec):
    base = (from_file.parent / spec).resolve()
    for candidate in (base, Path(str(base) + '.js'), Path(str(base) + '.json'), base / 'index.js'):
        if candidate.is_file():
            return candidate
    return None


def module_closure(entries=ENTRIES):
    """Every file reached by literal relative requires from the entry points. Must stay inside
    services/ or packages/ and never reach a test/ or fixtures/ folder."""
    allowed = (ROOT / 'services', ROOT / 'packages')
    seen, queue = set(), [ROOT / e for e in entries]
    while queue:
        file = queue.pop().resolve()
        if file in seen:
            continue
        rel = file.relative_to(ROOT)
        if not any(str(file).startswith(str(a) + os.sep) for a in allowed) or {'test', 'fixtures', 'node_modules'} & set(rel.parts):
            raise SystemExit('Tool code may not require ' + rel.as_posix())
        seen.add(file)
        if file.suffix != '.js':
            continue
        source = file.read_text(encoding='utf-8')
        for match in REQUIRE_RE.finditer(source):
            spec = match.group(2)
            if _commented(source, match.start()) or not re.match(r'\.\.?/', spec):
                continue
            target = _resolve(file, spec)
            if target is None:
                if spec.endswith('.node'):
                    continue  # native addon, packaged from --native
                raise SystemExit(rel.as_posix() + ': cannot resolve require(' + spec + ')')
            queue.append(target)
    return sorted(p.relative_to(ROOT).as_posix() for p in seen)


def copy(source, destination):
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        raise RuntimeError('Duplicate payload path: ' + str(destination))
    shutil.copyfile(str(source), str(destination))


def stage_sources(files):
    modules = module_closure()
    for rel in modules:
        copy(ROOT / rel, files / rel)
    copy(ROOT / 'services/supervisor/identity.json', files / 'services/supervisor/identity.json')
    copy(ROOT / 'services/supervisor/check.sh', files / 'check.sh')
    copy(ROOT / 'LICENSE', files / 'LICENSE')
    copy(ROOT / 'THIRD_PARTY_NOTICES.md', files / 'THIRD_PARTY_NOTICES.md')
    for file in sorted((ROOT / 'licenses').glob('*.txt')):
        copy(file, files / 'licenses' / file.name)
    return modules


def stage_native(files, native):
    """Copies and re-checks the docker_build.sh output against its provenance."""
    native = Path(native).resolve()
    provenance = json.loads((native / 'native-provenance.json').read_text())
    if provenance.get('identitySha256') != sha(ROOT / 'services/supervisor/identity.json'):
        raise SystemExit('Native files were built for another identity.json')
    for name, kind in sorted(NATIVE_FILES.items()):
        source = native / name
        record = provenance['files'].get(name)
        if source.is_symlink() or not source.is_file() or not record:
            raise SystemExit('Native file missing: ' + name)
        if sha(source) != record['sha256']:
            raise SystemExit('Native file differs from its provenance: ' + name)
        repo_source = ROOT / record['source']
        if sha(repo_source) != record['sourceSha256']:
            raise SystemExit('Native file was built from another version of ' + record['source'])
        elf_audit.audit(str(source), kind)
        copy(source, files / name)
    return provenance


def stage_fake_native(files):
    for name in NATIVE_FILES:
        target = files / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('FIXTURE placeholder for ' + name + ' (packaging test, not a binary)\n')
    return {'fake': True}


def stage_player(files, player):
    record = elf_audit.audit(str(player), 'program')
    copy(player, files / PLAYER)
    return record


def tmdb_key_from_env(dry_run, environ=None):
    """The built-in TMDB key from $TMDB_API_KEY, or None in a dry run without it. Never echoes it."""
    environ = os.environ if environ is None else environ
    value = environ.get(TMDB_KEY_ENV, '').strip()
    if not value:
        if dry_run:
            return None
        raise SystemExit(TMDB_KEY_ENV + ' is empty: a release needs the built-in TMDB key (ADR-0026). '
                         'Set the GitHub Actions secret ' + TMDB_KEY_ENV + '; keyless releases are refused.')
    if not TMDB_V3_KEY.fullmatch(value):
        raise SystemExit(TMDB_KEY_ENV + ' is not a TMDB v3 API key (32 hex characters); the value is not shown')
    return value


def report_url_from_env(environ=None):
    """The report relay URL from $CINEDRIVE_REPORT_URL, normalised (no trailing slash), or None."""
    environ = os.environ if environ is None else environ
    value = environ.get(REPORT_URL_ENV, '').strip()
    if not value:
        return None
    if len(value) > 512 or not REPORT_URL.fullmatch(value):
        raise SystemExit(REPORT_URL_ENV + ' must be an https URL without userinfo, path, query or fragment '
                         '(ADR-0028), e.g. https://<worker>.<account>.workers.dev')
    value = value.rstrip('/')
    if value.endswith('/report'):
        value = value[:-len('/report')]
    return value


def stage_report_url(files, url):
    target = files / REPORT_URL_FILE
    if target.exists():
        raise RuntimeError('Duplicate payload path: ' + REPORT_URL_FILE)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps({'schema': 1, 'url': url}) + '\n', encoding='ascii')


def stage_tmdb_key(files, key):
    target = files / TMDB_KEY_FILE
    if target.exists():
        raise RuntimeError('Duplicate payload path: ' + TMDB_KEY_FILE)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps({'schema': 1, 'tmdbApiKey': key}) + '\n', encoding='ascii')


def normalize_modes(stage):
    for file in stage.rglob('*'):
        if file.is_symlink():
            raise RuntimeError('Symlink in tool payload: ' + str(file))
        if file.is_dir():
            file.chmod(0o755)
        elif file.is_file():
            rel = file.relative_to(stage).as_posix()
            name = rel[len('files/'):] if rel.startswith('files/') else rel
            file.chmod(0o755 if name in EXECUTABLES else 0o644)
        else:
            raise RuntimeError('Nonregular tool payload: ' + str(file))


def deterministic_tgz(stage, artifact):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w', format=tarfile.USTAR_FORMAT) as archive:
        for file in sorted(stage.rglob('*'), key=lambda p: p.relative_to(stage).as_posix()):
            if file.is_dir():
                continue
            if file.is_symlink() or not file.is_file():
                raise RuntimeError('Nonregular tool payload')
            item = tarfile.TarInfo(file.relative_to(stage).as_posix())
            item.size = file.stat().st_size
            item.mode = file.stat().st_mode & 0o777
            item.uid = item.gid = item.mtime = 0
            item.uname = item.gname = ''
            with file.open('rb') as source:
                archive.addfile(item, source)
    with Path(artifact).open('wb') as target, gzip.GzipFile(fileobj=target, filename='', mode='wb', mtime=0, compresslevel=9) as gz:
        gz.write(raw.getvalue())


def build_tool(work, output, version, native=None, player=None, fake_native=False, dry_run=False, tmdb_key=None, report_url=None):
    ident = identity()
    stage = Path(work) / 'tool'
    files = stage / 'files'
    files.mkdir(parents=True)
    modules = stage_sources(files)
    native_record = stage_fake_native(files) if fake_native else stage_native(files, native)
    player_record = stage_player(files, player) if player else None
    if tmdb_key:
        stage_tmdb_key(files, tmdb_key)
    if report_url:
        stage_report_url(files, report_url)
    record = {
        'schema': 1, 'version': version, 'tool': ident['toolId'], 'dryRun': bool(dry_run),
        'identitySha256': sha(ROOT / 'services/supervisor/identity.json'),
        'modules': {m: sha(ROOT / m) for m in modules},
        'native': native_record,
        'player': player_record or {'present': False},
        'tmdbKey': {'present': bool(tmdb_key)},
        'reportRelay': {'present': bool(report_url)},
        'incomplete': ([] if player_record else ['cinedrive-playerd']) + (['native'] if fake_native else []) + ([] if tmdb_key else ['tmdb-key']),
    }
    text = json.dumps(record, indent=2, sort_keys=True) + '\n'
    (files / 'build-provenance.json').write_text(text)
    (Path(output) / 'tool-provenance.json').write_text(text)
    copy(ROOT / 'units' / ident['unit'], stage / 'units' / ident['unit'])
    normalize_modes(stage)
    rows = []
    for file in sorted(files.rglob('*'), key=lambda p: p.relative_to(files).as_posix()):
        if file.is_file():
            rows.append({'path': file.relative_to(files).as_posix(), 'mode': format(file.stat().st_mode & 0o7777, '04o'), 'sha256': sha(file)})
    metadata = component_metadata(version, ident)
    metadata['files'] = rows
    (stage / 'component.json').write_text(json.dumps(metadata, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    (stage / 'component.json').chmod(0o644)
    artifact = Path(output) / (metadata['id'] + '@' + version + '.tgz')
    deterministic_tgz(stage, artifact)
    return {'id': metadata['id'], 'kind': 'tool', 'version': version, 'title': TITLE, 'description': DESCRIPTION,
            'mguHmi': ['ID7'], 'requires': metadata['requires'],
            'artifact': {'name': artifact.name, 'size': artifact.stat().st_size, 'sha256': sha(artifact)},
            'uninstallable': True}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', required=True)
    parser.add_argument('--version', help='Defaults to package.json version (must match)')
    parser.add_argument('--native', type=Path, help='release/docker_build.sh output')
    parser.add_argument('--player', type=Path, help='release build of cinedrive-playerd')
    parser.add_argument('--fake-native', action='store_true', help='FIXTURE placeholders (tests only)')
    parser.add_argument('--dry-run', action='store_true', help='allow a build without the player; never publishable')
    args = parser.parse_args()
    if bool(args.native) == bool(args.fake_native):
        parser.error('give exactly one of --native or --fake-native')
    if args.fake_native and not args.dry_run:
        parser.error('--fake-native needs --dry-run')
    if not args.player and not args.dry_run:
        parser.error('--player is required (or --dry-run)')
    tmdb_key = tmdb_key_from_env(args.dry_run)
    report_url = report_url_from_env()
    if hasattr(os, 'geteuid') and os.geteuid() == 0:
        raise SystemExit('Refusing to build as root')
    version = args.version or package_version()
    if not SEMVER.fullmatch(version) or version != package_version():
        raise SystemExit('Version must be x.y.z and equal package.json')
    output = Path(args.out).resolve()
    output.mkdir(parents=True, exist_ok=True)
    if list(output.iterdir()):
        raise SystemExit('Release output must be empty')
    with tempfile.TemporaryDirectory(prefix='cinedrive-release-') as temporary:
        entry = build_tool(Path(temporary), output, version, args.native, args.player, args.fake_native, args.dry_run, tmdb_key, report_url)
    (output / 'components.json').write_text(json.dumps([entry], indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps(entry, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
