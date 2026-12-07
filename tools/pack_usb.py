#!/usr/bin/env python3
"""
pack_usb.py - Packs idrive78-player-d and idrive78_player into a Store-compatible
USB stick repository at dist/usb-repo/mgu-repo/idrive78-video-player/ (schema 2 catalog.json).
"""
import gzip
import hashlib
import io
import json
import os
import tarfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, 'dist', 'usb-repo', 'mgu-repo', 'idrive78-video-player')
PKG_DIR = os.path.join(OUT_DIR, 'packages')
MTIME = 1765065600


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def write_tgz(out_path, members):
    """members: list of (arcname, data_bytes, mode). Deterministic USTAR tar + gzip."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w', format=tarfile.USTAR_FORMAT) as tf:
        for arcname, data, mode in members:
            ti = tarfile.TarInfo(name=arcname)
            ti.size = len(data)
            ti.mode = mode
            ti.uid = 0
            ti.gid = 0
            ti.uname = 'root'
            ti.gname = 'root'
            ti.mtime = MTIME
            tf.addfile(ti, io.BytesIO(data))
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, 'wb') as f:
        with gzip.GzipFile(filename='', mode='wb', fileobj=f, mtime=0) as gz:
            gz.write(buf.getvalue())
    raw = open(out_path, 'rb').read()
    return len(raw), sha256_bytes(raw)


def pack_tool():
    tool_dir = os.path.join(ROOT, 'native', 'idrive78-player-d')
    eng_bin = os.path.join(ROOT, 'native', 'player-engine', 'build', 'out', 'idrive78-player-engine')
    if not os.path.isfile(eng_bin):
        raise SystemExit('Missing engine binary: %s (run bash tools/build_engine.sh first)' % eng_bin)

    comp = json.load(open(os.path.join(tool_dir, 'component.json'), 'r', encoding='utf-8'))
    members = []

    for fspec in comp.get('files', []):
        src = os.path.normpath(os.path.join(tool_dir, fspec['from']))
        data = open(src, 'rb').read()
        fspec['sha256'] = sha256_bytes(data)
        fspec['size'] = len(data)
        mode = int(fspec.get('mode', '0644'), 8)
        members.append(('files/' + fspec['path'], data, mode))

    for uspec in comp.get('units', []):
        src = os.path.normpath(os.path.join(tool_dir, uspec['from']))
        data = open(src, 'rb').read()
        members.append(('units/' + uspec['name'], data, 0o644))

    comp_bytes = (json.dumps(comp, indent=2) + '\n').encode('utf-8')
    members.insert(0, ('component.json', comp_bytes, 0o644))

    name = '%s@%s.tgz' % (comp['id'], comp['version'])
    out_tgz = os.path.join(PKG_DIR, name)
    sz, digest = write_tgz(out_tgz, members)
    return {
        'id': comp['id'],
        'kind': 'tool',
        'version': comp['version'],
        'title': comp['title'],
        'description': comp['description'],
        'mguHmi': comp['mguHmi'],
        'requires': comp.get('requires', {}),
        'uninstallable': True,
        'artifact': {
            'name': name,
            'size': sz,
            'sha256': digest,
            'url': 'packages/' + name,
        },
    }


def pack_app():
    app_dir = os.path.join(ROOT, 'apps', 'idrive78_player')
    mgu_app = json.load(open(os.path.join(app_dir, 'mgu-app.json'), 'r', encoding='utf-8'))
    rel = json.load(open(os.path.join(app_dir, 'release.json'), 'r', encoding='utf-8'))
    pkg_meta = json.load(open(os.path.join(app_dir, 'package', 'package.json'), 'r', encoding='utf-8'))

    members = []
    for root_file in ('mgu-app.json', 'app.json', 'icon.png'):
        p = os.path.join(app_dir, root_file)
        if os.path.isfile(p):
            members.append((root_file, open(p, 'rb').read(), 0o644))

    for mod in mgu_app.get('modules', []):
        p = os.path.join(app_dir, mod)
        members.append((mod, open(p, 'rb').read(), 0o644))

    tree = mgu_app.get('tree', 'package')
    tree_dir = os.path.join(app_dir, tree)
    for dp, dns, fns in os.walk(tree_dir):
        dns.sort()
        fns.sort()
        for fn in fns:
            full = os.path.join(dp, fn)
            rel_path = os.path.relpath(full, app_dir).replace(os.sep, '/')
            members.append((rel_path, open(full, 'rb').read(), 0o644))

    name = '%s@%s.tgz' % (mgu_app['id'], mgu_app['version'])
    out_tgz = os.path.join(PKG_DIR, name)
    sz, digest = write_tgz(out_tgz, members)

    icon_src = os.path.join(app_dir, 'icon.png')
    icon_name = mgu_app['id'] + '.png'
    icon_bytes = open(icon_src, 'rb').read()
    with open(os.path.join(OUT_DIR, icon_name), 'wb') as f:
        f.write(icon_bytes)

    return {
        'id': mgu_app['id'],
        'kind': 'app',
        'version': mgu_app['version'],
        'title': mgu_app.get('title', pkg_meta.get('name', mgu_app['id'])),
        'description': pkg_meta.get('description', ''),
        'mguHmi': rel.get('mguHmi', ['ID7', 'ID8']),
        'mguLocalOnly': True,
        'build': 'unit',
        'requires': rel.get('requires', {}),
        'uninstallable': True,
        'icon': icon_name,
        'iconSha256': sha256_bytes(icon_bytes),
        'artifact': {
            'name': name,
            'size': sz,
            'sha256': digest,
            'url': 'packages/' + name,
        },
    }


def main():
    os.makedirs(PKG_DIR, exist_ok=True)
    tool_entry = pack_tool()
    app_entry = pack_app()
    catalog = {
        'schema': 2,
        'name': 'iDrive 7/8 Video Player',
        'components': [tool_entry, app_entry],
    }
    cat_path = os.path.join(OUT_DIR, 'catalog.json')
    with open(cat_path, 'w', encoding='utf-8') as f:
        json.dump(catalog, f, indent=2)
        f.write('\n')
    print('Packed USB/Store repo at:', OUT_DIR)
    print('  tool:', tool_entry['artifact']['name'], tool_entry['artifact']['size'], 'bytes')
    print('  app: ', app_entry['artifact']['name'], app_entry['artifact']['size'], 'bytes')


if __name__ == '__main__':
    main()
