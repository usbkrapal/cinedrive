# SPDX-License-Identifier: MIT
"""Prepare and publish a CINEDRIVE Store release on GitHub Releases.

Adapted from mgu-lampa release/publish.py (MIT, ours; itself from pllanaio/mgu-browser
release/publish.py, MIT, Copyright (c) 2026 Leon Pllana and contributors; see
THIRD_PARTY_NOTICES.md). Changes: one tool (cinedrive-d) and one app (cinedrive), the repository
comes from --repository or GITHUB_REPOSITORY (no owner is written into the code), a --dry-run
prepare for local checks.

    prepare  --out DIR --commit SHA [--player-compliance DIR] [--dry-run]
                                                  catalog.json (schema 2), SHA256SUMS and
                                                  publication-build.json next to the artifacts
                                                  (offline). Without --dry-run it refuses dry-run,
                                                  fake-native or player-less tool builds.
    publish  --out DIR --tag vX.Y.Z               uploads into a draft release, verifies every
                                                  download, publishes it, and only then switches
                                                  catalog.json in the "catalog" release

Rules (release/README.md): published bytes are never replaced; drafts and prereleases are ignored
by the Store; "@" is "%40" in URLs; the app artifact never contains node_modules/oap-sdk. Nothing
here runs from release/build.py; only .github/workflows/release.yml (on a pushed v* tag) or a
maintainer runs "publish".
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
REPOSITORY = os.environ.get('GITHUB_REPOSITORY', '')
SEMVER = re.compile(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)')
ASSET_NAME = re.compile(r'[a-zA-Z0-9_@.\-]+')


def sha(file):
    return hashlib.sha256(Path(file).read_bytes()).hexdigest()


def run(args, check=True):
    result = subprocess.run([str(a) for a in args], text=True, capture_output=True)
    if check and result.returncode:
        raise RuntimeError('Command failed: ' + ' '.join(str(a) for a in args[:4]) + '\n' + result.stderr.strip())
    return result


def api(endpoint, method='GET', body=None):
    args = ['gh', 'api', '--method', method, endpoint]
    if body is None:
        return json.loads(run(args).stdout)
    with tempfile.TemporaryDirectory(prefix='mgu-api-body-') as work:
        file = Path(work) / 'request.json'
        file.write_text(json.dumps(body))
        return json.loads(run(args + ['--input', file]).stdout)


def download_url(tag, name):
    return 'https://github.com/' + REPOSITORY + '/releases/download/' + tag + '/' + quote(name, safe='')


def identity():
    return json.loads((ROOT / 'services/supervisor/identity.json').read_text(encoding='utf-8'))


def owner():
    return REPOSITORY.split('/')[0] if REPOSITORY else None


TMDB_KEY_MEMBER = 'files/services/cinedrive-core/tmdb_builtin_key.json'


def app_row(ident, version, file, tag, tmdb_key=None):
    """Catalog row of the app, from apps/<appId>/app.json and mgu-repo.json. `tmdb_key`: the built-in
    key read from the tool package; the app package must not contain it (ADR-0026)."""
    manifest = json.loads((ROOT / 'apps' / ident['appId'] / 'app.json').read_text(encoding='utf-8'))
    repo = json.loads((ROOT / 'mgu-repo.json').read_text(encoding='utf-8'))
    if manifest.get('id') != ident['appId'] or manifest.get('version') != version:
        raise RuntimeError('app.json id/version differ from identity/release')
    requires = repo['apps']['requires']
    if requires.get(ident['toolId']) != version:
        raise RuntimeError('mgu-repo.json must require the tool of the same version')
    with tarfile.open(str(file)) as archive:
        if any(m.name.startswith(('node_modules/oap-sdk/', 'package/node_modules/oap-sdk/')) for m in archive):
            raise RuntimeError('Proprietary SDK cannot be published')
        for member in archive:
            if 'tmdb_builtin_key' in member.name:
                raise RuntimeError('The app package contains a TMDB key file: ' + member.name)
            if tmdb_key and member.isfile() and tmdb_key in archive.extractfile(member).read():
                raise RuntimeError('The app package contains the built-in TMDB key (in ' + member.name + ')')
    row = {'id': ident['appId'], 'kind': 'app', 'version': version, 'title': manifest['title'],
           'description': manifest.get('description', ''), 'mguHmi': ['ID7'], 'requires': requires,
           'artifact': {'name': file.name, 'size': file.stat().st_size, 'sha256': sha(file)},
           'uninstallable': True}
    return row


def publishable_problems(provenance):
    """Why a tool build may not be published (empty list = publishable)."""
    problems = []
    if provenance.get('dryRun'):
        problems.append('built with --dry-run')
    if (provenance.get('native') or {}).get('fake') or not (provenance.get('native') or {}).get('files'):
        problems.append('native files are FIXTURE placeholders or missing')
    if not (provenance.get('player') or {}).get('sha256'):
        problems.append('cinedrive-playerd release binary missing')
    if not (provenance.get('tmdbKey') or {}).get('present'):
        problems.append('built-in TMDB key missing (TMDB_API_KEY, ADR-0026)')
    if provenance.get('incomplete'):
        problems.append('incomplete: ' + ', '.join(provenance['incomplete']))
    return problems


# LGPL-2.1 compliance files of the release player (docs/PLAYER.md §11, ADR-0006): published as
# release assets next to the binary so the FFmpeg source, configure line, relink objects and the
# licence text are available for as long as the binary is.
COMPLIANCE_FILES = [
    'ffmpeg-{ffmpeg}.tar.xz', 'ffmpeg-{ffmpeg}-CONFIGURE_LINE.txt', 'LICENSE.FFmpeg-LGPL-2.1.txt',
    'cinedrive-playerd-objects.tar', 'cinedrive-playerd-BUILDINFO.txt', 'cinedrive-playerd-audit.txt',
    'cinedrive-playerd-SHA256SUMS',
]
FFMPEG_VERSION = re.compile(r'ffmpeg-(\d+\.\d+(?:\.\d+)?)\.tar\.xz')


def stage_compliance(output, source, player_sha):
    """Copies the player's LGPL files into OUTPUT after checking them against their own checksum
    list and against the player inside the tool package. Returns the asset names."""
    source = Path(source).resolve()
    tarballs = sorted(source.glob('ffmpeg-*.tar.xz'))
    match = len(tarballs) == 1 and FFMPEG_VERSION.fullmatch(tarballs[0].name)
    if not match:
        raise RuntimeError('Player compliance directory needs exactly one ffmpeg-<version>.tar.xz')
    names = [n.format(ffmpeg=match.group(1)) for n in COMPLIANCE_FILES]
    for name in names:
        if (source / name).is_symlink() or not (source / name).is_file():
            raise RuntimeError('Player compliance file missing: ' + name)
    listed = {}
    for line in (source / 'cinedrive-playerd-SHA256SUMS').read_text().splitlines():
        digest, _, name = line.partition('  ')
        listed[name] = digest
    for name in names:
        if name != 'cinedrive-playerd-SHA256SUMS' and listed.get(name) != sha(source / name):
            raise RuntimeError('Player compliance file differs from cinedrive-playerd-SHA256SUMS: ' + name)
    if listed.get('cinedrive-playerd-x86_64') != player_sha:
        raise RuntimeError('The player in the tool package is not the build the compliance files describe')
    lock = (ROOT / 'native/player/release/ffmpeg.lock').read_text()
    pinned = re.search(r'^FFMPEG_SHA256=([0-9a-f]{64})$', lock, re.M)
    if not pinned or listed.get(tarballs[0].name) != pinned.group(1):
        raise RuntimeError('FFmpeg tarball is not the one pinned in native/player/release/ffmpeg.lock')
    if source == Path(output).resolve():
        raise RuntimeError('--player-compliance must be a different directory from --out')
    for name in names:
        shutil.copyfile(str(source / name), str(output / name))
    return names


def require_compliance(compliance, dry_run):
    if not compliance and not dry_run:
        raise RuntimeError('--player-compliance DIR is required: the LGPL source, configure line, relink objects and licence text must be published')


def prepare(output, version, commit, dry_run=False, compliance=None):
    if not SEMVER.fullmatch(version):
        raise RuntimeError('Version must be x.y.z')
    if not re.fullmatch('[0-9a-f]{40}', commit):
        raise RuntimeError('A full 40-hex source commit is required')
    if not dry_run and not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', REPOSITORY):
        raise RuntimeError('Set --repository owner/repo (or GITHUB_REPOSITORY)')
    ident = identity()
    tag = 'v' + version
    provenance = json.loads((output / 'tool-provenance.json').read_text())
    if provenance.get('version') != version:
        raise RuntimeError('Tool provenance names another version')
    problems = publishable_problems(provenance)
    if problems and not dry_run:
        raise RuntimeError('Not publishable: ' + '; '.join(problems))
    tool = output / (ident['toolId'] + '@' + version + '.tgz')
    with tarfile.open(str(tool)) as archive:
        manifest = json.load(archive.extractfile('component.json'))
        if manifest['id'] != ident['toolId'] or manifest['version'] != version:
            raise RuntimeError('Unexpected tool identity')
        if archive.extractfile('files/build-provenance.json').read() != (output / 'tool-provenance.json').read_bytes():
            raise RuntimeError('Packaged provenance differs')
        listed = {row['path']: row['sha256'] for row in manifest['files']}
        names_in_tool = set(archive.getnames())
        tmdb_key = None
        if TMDB_KEY_MEMBER in names_in_tool:
            tmdb_key = json.load(archive.extractfile(TMDB_KEY_MEMBER)).get('tmdbApiKey', '').encode('ascii')
            if not tmdb_key:
                raise RuntimeError('The built-in TMDB key file in the tool package is empty')
        elif not dry_run:
            raise RuntimeError('The tool package has no built-in TMDB key (ADR-0026)')
        for member in archive:
            if member.name.startswith('files/'):
                if hashlib.sha256(archive.extractfile(member).read()).hexdigest() != listed.get(member.name[len('files/'):]):
                    raise RuntimeError('component.json files[] differs from the payload: ' + member.name)
    components = json.loads((output / 'components.json').read_text())
    tool_row = next(c for c in components if c['id'] == ident['toolId'])
    if tool_row['artifact']['sha256'] != sha(tool):
        raise RuntimeError('components.json differs from the tool artifact')
    tool_row = dict(tool_row)
    tool_row['artifact'] = dict(tool_row['artifact'])
    rows = [tool_row]
    names = [tool.name, 'tool-provenance.json']
    if compliance:
        names += stage_compliance(output, compliance, (provenance.get('player') or {}).get('sha256'))
    else:
        require_compliance(compliance, dry_run)
    app = output / (ident['appId'] + '@' + version + '.tgz')
    if app.is_file():
        rows.append(app_row(ident, version, app, tag, tmdb_key))
        names.insert(0, app.name)
    elif not dry_run:
        raise RuntimeError('App artifact ' + app.name + ' missing (tools/build_store.py --release-package)')
    for row in rows:
        if REPOSITORY:
            row['artifact']['url'] = download_url(tag, row['artifact']['name'])
            row['author'] = owner()
    catalog = {'schema': 2, 'components': rows, 'commit': commit}
    if dry_run:
        catalog['dryRun'] = True
        catalog['notPublishable'] = problems
    (output / 'catalog.json').write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    names.append('catalog.json')
    assets = [{'name': n, 'size': (output / n).stat().st_size, 'sha256': sha(output / n)} for n in names]
    (output / 'SHA256SUMS').write_text(''.join(a['sha256'] + '  ' + a['name'] + '\n' for a in assets))
    record = {'repository': REPOSITORY or None, 'sourceCommit': commit, 'version': version, 'tag': tag,
              'dryRun': bool(dry_run), 'assets': assets}
    (output / 'publication-build.json').write_text(json.dumps(record, indent=2) + '\n')
    print('Prepared ' + ', '.join(names) + (' (DRY RUN, not publishable: ' + '; '.join(problems) + ')' if dry_run else ''))
    return record


def verify(output):
    record = json.loads((output / 'publication-build.json').read_text())
    for asset in record['assets']:
        name = asset['name']
        if not ASSET_NAME.fullmatch(name):
            raise RuntimeError('Unsafe release asset name')
        file = output / name
        if file.stat().st_size != asset['size'] or sha(file) != asset['sha256']:
            raise RuntimeError('Built asset changed after preparation: ' + name)
    expected = ''.join(a['sha256'] + '  ' + a['name'] + '\n' for a in record['assets'])
    if (output / 'SHA256SUMS').read_text() != expected:
        raise RuntimeError('Checksum manifest differs from the prepared build')
    return record, record['assets'] + [{'name': 'SHA256SUMS', 'sha256': sha(output / 'SHA256SUMS')}]


def upload_asset(release_id, file, name=None):
    name = name or file.name
    url = 'https://uploads.github.com/repos/' + REPOSITORY + '/releases/' + str(release_id) + '/assets?name=' + quote(name, safe='')
    return json.loads(run(['gh', 'api', url, '--method', 'POST', '--input', file,
                           '--header', 'Content-Type: application/octet-stream']).stdout)


def check_download(asset, expected):
    with tempfile.TemporaryDirectory(prefix='mgu-asset-check-') as work:
        file = Path(work) / 'asset'
        with file.open('wb') as target:
            result = subprocess.run(['gh', 'api', 'repos/' + REPOSITORY + '/releases/assets/' + str(asset['id']),
                                     '--header', 'Accept: application/octet-stream'], stdout=target, stderr=subprocess.PIPE)
        if result.returncode:
            raise RuntimeError('Asset download failed: ' + result.stderr.decode('utf-8', 'replace'))
        if sha(file) != expected:
            raise RuntimeError('Uploaded asset differs: ' + asset['name'])


def find_release(tag):
    result = run(['gh', 'api', '--paginate', 'repos/' + REPOSITORY + '/releases?per_page=100',
                  '--jq', '.[] | select(.tag_name == ' + json.dumps(tag) + ')']).stdout.strip()
    return json.loads(result.splitlines()[0]) if result else None


def check_tag(tag, commit):
    obj = api('repos/' + REPOSITORY + '/git/ref/tags/' + tag)['object']
    if obj['type'] == 'tag':
        obj = api('repos/' + REPOSITORY + '/git/tags/' + obj['sha'])['object']
    if obj['type'] != 'commit' or obj['sha'] != commit:
        raise RuntimeError('Tag ' + tag + ' does not point at the prepared source commit')


def switch_catalog(output, version):
    """Upload the new catalog under a pending name, then swap names; keep the old one."""
    new_hash = sha(output / 'catalog.json')
    try:
        catalog_release = api('repos/' + REPOSITORY + '/releases/tags/catalog')
    except RuntimeError as error:
        if 'HTTP 404' not in str(error):
            raise
        catalog_release = api('repos/' + REPOSITORY + '/releases', 'POST',
                              {'tag_name': 'catalog', 'name': 'Store catalog', 'body': 'MGU Store schema-2 catalog (catalog.json).', 'draft': False})
    active = next((a for a in catalog_release['assets'] if a['name'] == 'catalog.json'), None)
    if active is not None:
        try:
            check_download(active, new_hash)
            print('Store catalog already matches the prepared build')
            return
        except RuntimeError:
            pass
    pending_name = 'catalog-' + version + '.pending.json'
    pending = next((a for a in catalog_release['assets'] if a['name'] == pending_name), None)
    if pending is None:
        pending = upload_asset(catalog_release['id'], output / 'catalog.json', pending_name)
    check_download(pending, new_hash)
    if active is None:
        api('repos/' + REPOSITORY + '/releases/assets/' + str(pending['id']), 'PATCH', {'name': 'catalog.json'})
        return
    backup_name = 'catalog-before-' + version + '.json'
    if any(a['name'] == backup_name for a in catalog_release['assets']):
        raise RuntimeError('Catalog backup name already exists; refusing an overwrite')
    api('repos/' + REPOSITORY + '/releases/assets/' + str(active['id']), 'PATCH', {'name': backup_name})
    try:
        renamed = api('repos/' + REPOSITORY + '/releases/assets/' + str(pending['id']), 'PATCH', {'name': 'catalog.json'})
        check_download(renamed, new_hash)
    except Exception:
        try:
            api('repos/' + REPOSITORY + '/releases/assets/' + str(pending['id']), 'PATCH', {'name': pending_name})
        finally:
            api('repos/' + REPOSITORY + '/releases/assets/' + str(active['id']), 'PATCH', {'name': 'catalog.json'})
        raise


# The release notes below describe this version only. Bump it together with package.json and rewrite the
# version-specific paragraph; release_body() refuses any other version (test/packaging.test.js).
NOTES_VERSION = '0.1.7'


def release_body(version):
    """Release notes: what the build is, what is new, and its codec, patent and LGPL position (ROADMAP Phase 9,
    ADR-0004 revision 5, ADR-0033, docs/LICENSE_AUDIT.md section 3.1). Not legal advice; nothing here was
    verified on a car."""
    if version != NOTES_VERSION:
        raise RuntimeError('Release notes are written for ' + NOTES_VERSION + ', not ' + version
                           + '; update release_body() in release/publish.py')
    return (
        'CINEDRIVE ' + version + ' for BMW iDrive 7 (MGU Store). Experimental, not verified on a car. '
        'No content, sources, servers or keys are included. See docs/INSTALL.md.\n\n'
        'Update CINEDRIVE and cinedrive-d ' + version + ' together: an old app with a new service (or the '
        'reverse) has no film sound.\n\n'
        'New in ' + version + ': the film\'s sound goes as one continuous PCM stream from the player '
        'cinedrive-playerd into the car\'s sound system (SmartX); libasound is loaded at run time, not linked. '
        'There is no fallback to the car\'s media player and no sound setting: if the sound cannot start, the '
        'film plays silent and the player screen says why (ADR-0004 revision 5). The film title and TMDB poster '
        'on the instrument cluster are always on; their setting is gone. The \u00ab\u0412\u044b\u043a\u043b\u044e\u0447\u0438\u0442\u044c \u0432\u0438\u0434\u0435\u043e\u00bb button was removed from the '
        'player (ADR-0020 revision 6). Pictures in the catalogue load reliably, without a touch. Diagnostics '
        'always shows \u00ab\u041e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c \u043e\u0442\u0447\u0451\u0442\u00bb. Nothing in ' + version + ' has been verified on a car. Details: CHANGELOG.md.\n\n'
        'Codecs: the player decodes H.264 and HEVC (HEVC gated) with FFmpeg 5.1 '
        '(libavcodec, LGPL-2.1-or-later, statically linked, no GPL, nonfree or version3 parts, no network '
        'protocols) or the head unit\'s own hardware decoder. Every playable sound track (AAC, AC-3, E-AC-3, '
        'DTS core, TrueHD, MP3, MP2, Opus, Vorbis, FLAC, PCM) is decoded and mixed to stereo 48 kHz with '
        'libswresample. FFmpeg\'s native AAC encoder, the only encoder in the build, makes the silent file '
        'that carries the title and poster to the cluster (ADR-0033).\n\n'
        'Patents: H.264, HEVC and AAC (decoding and encoding) are covered by patent pools. The owner\'s '
        'position is that the AC-3 and DTS core patents have expired; MP3 patents expired in 2017; Opus, '
        'Vorbis and FLAC are royalty-free by their makers\' terms. Whether every patent on E-AC-3, TrueHD and '
        'the AAC encoder has expired was not verified. The LGPL and MIT licences grant no patent rights. '
        'CINEDRIVE is free and non-commercial; it is not sold or bundled with hardware. This is not legal '
        'advice (docs/LICENSE_AUDIT.md section 3.1, ADR-0033).\n\n'
        'LGPL compliance assets on this release: ffmpeg-<version>.tar.xz (unmodified source), '
        'ffmpeg-<version>-CONFIGURE_LINE.txt, LICENSE.FFmpeg-LGPL-2.1.txt, cinedrive-playerd-objects.tar, '
        'cinedrive-playerd-BUILDINFO.txt and cinedrive-playerd-SHA256SUMS. To relink the player with your '
        'own FFmpeg follow docs/PLAYER.md section 11. Third-party notices: THIRD_PARTY_NOTICES.md.')

def publish(output, tag):
    record, assets = verify(output)
    if record.get('dryRun'):
        raise RuntimeError('A dry-run preparation is never published')
    if record['repository'] != REPOSITORY:
        raise RuntimeError('Prepared for another repository')
    if record['tag'] != tag:
        raise RuntimeError('Prepared build is for ' + record['tag'])
    check_tag(tag, record['sourceCommit'])
    current = find_release(tag)
    if current is None:
        current = api('repos/' + REPOSITORY + '/releases', 'POST',
                      {'tag_name': tag, 'target_commitish': record['sourceCommit'], 'draft': True,
                       'name': 'CINEDRIVE ' + record['version'] + ' (experimental)',
                       'body': release_body(record['version'])})
    if current['prerelease']:
        raise RuntimeError('Existing version is a prerelease')
    expected = {a['name']: a for a in assets}
    existing = {a['name']: a for a in current['assets']}
    if any(name not in expected for name in existing):
        raise RuntimeError('Existing version has unexpected assets; no overwrite allowed')
    for name, item in sorted(expected.items()):
        if name in existing:
            asset = existing[name]
        else:
            if not current['draft']:
                raise RuntimeError('Refusing to change a published version')
            asset = upload_asset(current['id'], output / name)
        check_download(asset, item['sha256'])
    if current['draft']:
        current = api('repos/' + REPOSITORY + '/releases/' + str(current['id']), 'PATCH', {'draft': False, 'make_latest': 'true'})
    for attempt in range(5):
        current = api('repos/' + REPOSITORY + '/releases/' + str(current['id']))
        if not current['draft']:
            break
        time.sleep(0.5 * (attempt + 1))
    else:
        raise RuntimeError('Versioned release was not published; Store catalog unchanged')
    switch_catalog(output, record['version'])
    print('Published ' + tag + '; Store catalog switched last')


def main():
    global REPOSITORY
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('operation', choices=['prepare', 'publish'])
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--version')
    parser.add_argument('--commit')
    parser.add_argument('--tag')
    parser.add_argument('--repository', help='owner/repo (default: GITHUB_REPOSITORY)')
    parser.add_argument('--player-compliance', type=Path, help='directory with the release player files (build_docker.sh output) published as LGPL compliance assets')
    parser.add_argument('--dry-run', action='store_true', help='prepare only; marks catalog.json as not publishable')
    args = parser.parse_args()
    if args.repository:
        REPOSITORY = args.repository
    output = args.out.resolve()
    if args.operation == 'prepare':
        version = args.version or json.loads((ROOT / 'package.json').read_text())['version']
        commit = args.commit or run(['git', '-C', ROOT, 'rev-parse', 'HEAD']).stdout.strip()
        prepare(output, version, commit, args.dry_run, args.player_compliance)
    else:
        if not args.tag:
            parser.error('--tag is required for publish')
        if args.dry_run:
            parser.error('publish has no --dry-run')
        publish(output, args.tag)


if __name__ == '__main__':
    main()
