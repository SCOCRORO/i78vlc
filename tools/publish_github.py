#!/usr/bin/env python3
"""
publish_github.py - Publishes built components into GitHub Releases (`catalog` +
`<id>@<version>` releases) in the exact format read by robertnisipeanu/mgu-store.
For private repositories, sets artifact.url to GitHub's API asset URL
(`https://api.github.com/repos/<owner>/<repo>/releases/assets/<id>`).
"""
import copy
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, 'dist', 'usb-repo', 'mgu-repo', 'idrive78-video-player')
REPO = os.environ.get('MGU_GITHUB_REPO', 'SCOCRORO/i78vlc')


def gh(args):
    return subprocess.check_output(['gh'] + args, text=True).strip()


def gh_json(args):
    return json.loads(gh(args))


def ensure_release(tag, files, latest=True, title=None, notes=None):
    rel = None
    try:
        rel = gh_json(['api', 'repos/%s/releases/tags/%s' % (REPO, tag)])
    except subprocess.CalledProcessError:
        pass

    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    if rel is None:
        cmd = [
            'release', 'create', tag, '-R', REPO, '--target', commit,
            '--title', title or tag, '--notes', notes or tag,
            '--latest' if latest else '--latest=false',
        ] + files
        subprocess.check_call(['gh'] + cmd)
        return gh_json(['api', 'repos/%s/releases/tags/%s' % (REPO, tag)])

    for f in files:
        subprocess.check_call(['gh', 'release', 'upload', tag, '-R', REPO, '--clobber', f])
    return gh_json(['api', 'repos/%s/releases/tags/%s' % (REPO, tag)])


def main():
    subprocess.check_call([sys.executable, os.path.join(ROOT, 'tools', 'pack_usb.py')])
    cat_path = os.path.join(OUT_DIR, 'catalog.json')
    usb_cat = json.load(open(cat_path, 'r', encoding='utf-8'))

    repo_info = gh_json(['api', 'repos/%s' % REPO])
    is_public = repo_info.get('private') is False

    gh_cat = copy.deepcopy(usb_cat)
    icon_files = []

    for comp in gh_cat['components']:
        tag = '%s@%s' % (comp['id'], comp['version'])
        pkg_file = os.path.join(OUT_DIR, 'packages', comp['artifact']['name'])
        rel = ensure_release(
            tag,
            [pkg_file],
            latest=True,
            title='%s %s' % (comp.get('title', comp['id']), comp['version']),
            notes=comp.get('description', tag),
        )
        assets = [a for a in rel.get('assets', []) if a.get('name') == comp['artifact']['name']]
        if not assets:
            raise RuntimeError('Uploaded asset missing on release %s' % tag)
        asset = assets[0]
        comp['artifact']['url'] = asset['browser_download_url'] if is_public else asset['url']
        if comp.get('icon'):
            icon_path = os.path.join(OUT_DIR, comp['icon'])
            if os.path.isfile(icon_path) and icon_path not in icon_files:
                icon_files.append(icon_path)

    gh_cat_path = os.path.join(OUT_DIR, 'catalog.github.json')
    with open(gh_cat_path, 'w', encoding='utf-8') as f:
        json.dump(gh_cat, f, indent=2)
        f.write('\n')

    # Upload under exact filename `catalog.json`
    tmp_dir = os.path.join(OUT_DIR, '.gh-catalog')
    os.makedirs(tmp_dir, exist_ok=True)
    tmp_cat = os.path.join(tmp_dir, 'catalog.json')
    with open(tmp_cat, 'w', encoding='utf-8') as f:
        json.dump(gh_cat, f, indent=2)
        f.write('\n')

    ensure_release(
        'catalog',
        icon_files + [tmp_cat],
        latest=False,
        title='Catalog',
        notes='MGU Store catalog.json and component icons.',
    )
    print('Published MGU Store catalog release to', REPO, '(public=' + str(is_public) + ')')
    for comp in gh_cat['components']:
        print(' ', comp['id'] + '@' + comp['version'], '->', comp['artifact']['url'])


if __name__ == '__main__':
    main()
