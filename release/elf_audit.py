# SPDX-License-Identifier: MIT
"""Portable ELF checks for the native files of the cinedrive-d tool (no readelf needed).

The head unit is x86-64 with glibc 2.27 and the loader /lib/ld-linux-x86-64.so.2
(MGU_COMPATIBILITY section 1, VERIFIED). Every native file in the package is audited:

    static   launcher: ELF64 x86-64 executable, no interpreter, no DT_NEEDED, no GLIBC_ symbol versions
    napi     N-API addon: shared object, no interpreter, GLIBC versions <= 2.27, libc-family DT_NEEDED only
    program  player: static, or dynamic with interpreter /lib/ld-linux-x86-64.so.2, GLIBC <= 2.27,
             libc-family DT_NEEDED only (MSDK/VA are dlopen'ed at run time, ADR-0003)

    python3 release/elf_audit.py KIND FILE     prints the record as JSON, exit 1 when refused

Python 3.6 compatible (Ubuntu 18.04 builder).
"""
import hashlib
import json
import struct
import sys

GLIBC_MAX = (2, 27)
LOADER = '/lib/ld-linux-x86-64.so.2'
LIBC_FAMILY = ('libc.so.6', 'libm.so.6', 'libpthread.so.0', 'libdl.so.2', 'librt.so.1')
PT_DYNAMIC, PT_INTERP = 2, 3
SHT_DYNAMIC, SHT_VERNEED = 6, 0x6ffffffe
DT_NEEDED = 1


class AuditError(Exception):
    pass


def _cstr(data, offset):
    end = data.index(b'\0', offset)
    return data[offset:end].decode('ascii', 'replace')


def parse(data):
    """{'type', 'interp', 'dynamic', 'needed', 'versions'} of an ELF64 little-endian x86-64 file."""
    if len(data) < 64 or data[:4] != b'\x7fELF':
        raise AuditError('not an ELF file')
    if data[4] != 2 or data[5] != 1:
        raise AuditError('not ELF64 little-endian')
    e_type, e_machine = struct.unpack_from('<HH', data, 0x10)
    if e_machine != 62:
        raise AuditError('not x86-64')
    e_phoff, e_shoff = struct.unpack_from('<QQ', data, 0x20)
    e_phentsize, e_phnum, e_shentsize, e_shnum = struct.unpack_from('<HHHH', data, 0x36)
    interp, dynamic = None, False
    for i in range(e_phnum):
        off = e_phoff + i * e_phentsize
        p_type, = struct.unpack_from('<I', data, off)
        p_offset, = struct.unpack_from('<Q', data, off + 8)
        p_filesz, = struct.unpack_from('<Q', data, off + 32)
        if p_type == PT_INTERP:
            interp = data[p_offset:p_offset + p_filesz].rstrip(b'\0').decode('ascii', 'replace')
        elif p_type == PT_DYNAMIC:
            dynamic = True
    sections = []
    for i in range(e_shnum):
        off = e_shoff + i * e_shentsize
        sh_name, sh_type = struct.unpack_from('<II', data, off)
        sh_offset, sh_size = struct.unpack_from('<QQ', data, off + 24)
        sh_link, sh_info = struct.unpack_from('<II', data, off + 40)
        sections.append((sh_type, sh_offset, sh_size, sh_link, sh_info))
    needed, versions = [], set()
    for sh_type, sh_offset, sh_size, sh_link, sh_info in sections:
        if sh_type == SHT_DYNAMIC:
            strtab = sections[sh_link][1]
            for at in range(sh_offset, sh_offset + sh_size, 16):
                tag, val = struct.unpack_from('<qQ', data, at)
                if tag == 0:
                    break
                if tag == DT_NEEDED:
                    needed.append(_cstr(data, strtab + val))
        elif sh_type == SHT_VERNEED:
            strtab = sections[sh_link][1]
            at = sh_offset
            for _ in range(sh_info):
                _, cnt, _, aux, nxt = struct.unpack_from('<HHIII', data, at)
                a = at + aux
                for _ in range(cnt):
                    _, _, _, name, anext = struct.unpack_from('<IHHII', data, a)
                    versions.add(_cstr(data, strtab + name))
                    if not anext:
                        break
                    a += anext
                if not nxt:
                    break
                at += nxt
    glibc = sorted({v[len('GLIBC_'):] for v in versions if v.startswith('GLIBC_') and v[6:7].isdigit()},
                   key=lambda v: tuple(int(x) for x in v.split('.')))
    return {'type': {2: 'exec', 3: 'dyn'}.get(e_type, str(e_type)), 'interp': interp, 'dynamic': dynamic,
            'needed': needed, 'glibcVersions': glibc}


def _too_new(versions):
    return [v for v in versions if tuple(int(x) for x in v.split('.')) > GLIBC_MAX]


def audit(path, kind):
    with open(path, 'rb') as f:
        data = f.read()
    info = parse(data)
    if kind == 'static':
        if info['interp'] or info['needed'] or info['glibcVersions']:
            raise AuditError(path + ': launcher must be fully static')
    elif kind == 'napi':
        if info['type'] != 'dyn' or info['interp']:
            raise AuditError(path + ': N-API module must be a shared object without interpreter')
    elif kind == 'program':
        if info['interp'] not in (None, LOADER):
            raise AuditError(path + ': dynamic programs must use the unit loader ' + LOADER + ' (has ' + str(info['interp']) + ')')
    else:
        raise ValueError(kind)
    bad = [n for n in info['needed'] if n not in LIBC_FAMILY]
    if bad:
        raise AuditError(path + ': unexpected shared libraries ' + ', '.join(bad))
    if _too_new(info['glibcVersions']):
        raise AuditError(path + ': needs GLIBC ' + ', '.join(_too_new(info['glibcVersions'])) + ' (unit has 2.27)')
    info.update({'kind': kind, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
    return info


def main():
    if len(sys.argv) != 3:
        raise SystemExit('usage: elf_audit.py static|napi|program FILE')
    try:
        print(json.dumps(audit(sys.argv[2], sys.argv[1]), indent=2, sort_keys=True))
    except AuditError as error:
        print('refused: ' + str(error), file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
