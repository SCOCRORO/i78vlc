'use strict';
/**
 * usb_scanner.js - Read-only USB & local media scanner for BMW MGU (ID7 / ID8).
 * Node 8 compatible. Never follows symlinks, never mounts or remounts rw.
 */
const fs = require('fs');
const path = require('path');

const VIDEO_EXT = [
    '.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.ts', '.m2ts', '.mts',
    '.mpg', '.mpeg', '.vob', '.flv', '.3gp', '.ogv', '.ogm', '.wmv', '.asf',
    '.divx', '.rm', '.rmvb', '.dv', '.mxf',
];
const SUB_EXT = ['.srt', '.ass', '.ssa', '.vtt'];
const USB_FS = { vfat: 1, msdos: 1, texfat: 1, exfat: 1, tntfs: 1, ntfs: 1, fuseblk: 1, ext4: 1 };
const SKIP_DIRS = { 'System Volume Information': 1, '$RECYCLE.BIN': 1, '.Trashes': 1, 'mgu-repo': 1, 'LOST.DIR': 1 };
const DEFAULT_ROOTS = ['/media', '/run/media', '/mnt/usb'];
const MAX_DEPTH = 6;
const MAX_FILES = 1000;

function extOf(name) {
    const i = name.lastIndexOf('.');
    return i >= 0 ? name.slice(i).toLowerCase() : '';
}

function isVideo(name) { return VIDEO_EXT.indexOf(extOf(name)) >= 0; }
function isSub(name) { return SUB_EXT.indexOf(extOf(name)) >= 0; }

function naturalCmp(a, b) {
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function parseMounts(procMountsPath, allowedPrefixes) {
    const p = procMountsPath || '/proc/mounts';
    const prefixes = allowedPrefixes || DEFAULT_ROOTS;
    const mounts = [];
    let raw = '';
    try { raw = fs.readFileSync(p, 'utf8'); } catch (_) { return mounts; }
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 3) continue;
        const mp = parts[1].replace(/\\040/g, ' ');
        const fstype = parts[2].toLowerCase();
        if (!USB_FS[fstype]) continue;
        const ok = prefixes.some(function (pre) { return mp === pre || mp.indexOf(pre + '/') === 0; });
        if (!ok) continue;
        mounts.push({ label: path.basename(mp) || 'USB', path: mp, fstype: fstype });
    }
    return mounts;
}

function findExternalSubs(dir, videoName, dirEntries) {
    const base = videoName.slice(0, videoName.length - extOf(videoName).length);
    const subs = [];
    for (let i = 0; i < dirEntries.length; i++) {
        const n = dirEntries[i];
        if (!isSub(n)) continue;
        if (n.indexOf(base) !== 0) continue;
        const rest = n.slice(base.length);
        const ext = extOf(n);
        if (rest !== ext && rest[0] !== '.') continue;
        const full = path.join(dir, n);
        try {
            const st = fs.lstatSync(full);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            const tag = rest === ext ? 'default' : rest.slice(1, rest.length - ext.length);
            subs.push({ path: full, name: n, lang: tag || 'und', ext: ext.slice(1) });
        } catch (_) {}
    }
    return subs;
}

function scanRoots(opts) {
    opts = opts || {};
    const maxFiles = opts.maxFiles || MAX_FILES;
    const maxDepth = opts.maxDepth || MAX_DEPTH;
    const visited = Object.create(null);
    const items = [];

    let mounts = [];
    if (Array.isArray(opts.roots)) {
        mounts = opts.roots.map(function (r) { return { label: path.basename(r) || 'USB', path: r, fstype: 'dir' }; });
    } else {
        mounts = parseMounts(opts.procMounts, opts.prefixes);
        const fallbacks = opts.fallbackRoots || DEFAULT_ROOTS;
        for (let i = 0; i < fallbacks.length; i++) {
            const fb = fallbacks[i];
            if (!mounts.some(function (m) { return m.path === fb || fb.indexOf(m.path + '/') === 0 || m.path.indexOf(fb + '/') === 0; })) {
                try {
                    const st = fs.lstatSync(fb);
                    if (st.isDirectory() && !st.isSymbolicLink()) {
                        mounts.push({ label: path.basename(fb) || 'USB', path: fb, fstype: 'dir' });
                    }
                } catch (_) {}
            }
        }
    }

    function walk(mountLabel, dir, relDir, depth) {
        if (items.length >= maxFiles || depth > maxDepth) return;
        let st;
        try { st = fs.lstatSync(dir); } catch (_) { return; }
        if (st.isSymbolicLink() || !st.isDirectory()) return;
        const key = st.dev + ':' + st.ino;
        if (visited[key]) return;
        visited[key] = true;

        let names;
        try { names = fs.readdirSync(dir); } catch (_) { return; }
        names.sort(naturalCmp);

        for (let i = 0; i < names.length; i++) {
            if (items.length >= maxFiles) break;
            const name = names[i];
            if (!name || name[0] === '.' || SKIP_DIRS[name]) continue;
            const full = path.join(dir, name);
            let cst;
            try { cst = fs.lstatSync(full); } catch (_) { continue; }
            if (cst.isSymbolicLink()) continue;
            if (cst.isDirectory()) {
                walk(mountLabel, full, relDir ? relDir + '/' + name : name, depth + 1);
            } else if (cst.isFile() && isVideo(name)) {
                const subs = findExternalSubs(dir, name, names);
                items.push({
                    id: cst.dev + ':' + cst.ino,
                    name: name,
                    rel: relDir ? relDir + '/' + name : name,
                    mount: mountLabel,
                    path: full,
                    size: cst.size,
                    mtimeMs: Math.floor(cst.mtimeMs || (cst.mtime ? cst.mtime.getTime() : 0)),
                    ext: extOf(name).slice(1),
                    subs: subs,
                });
            }
        }
    }

    for (let i = 0; i < mounts.length; i++) {
        walk(mounts[i].label, mounts[i].path, '', 0);
    }

    items.sort(function (a, b) {
        const mc = naturalCmp(a.mount, b.mount);
        return mc !== 0 ? mc : naturalCmp(a.rel, b.rel);
    });
    return { mounts: mounts, items: items };
}

module.exports = {
    VIDEO_EXT: VIDEO_EXT,
    SUB_EXT: SUB_EXT,
    parseMounts: parseMounts,
    scanRoots: scanRoots,
    isVideo: isVideo,
    isSub: isSub,
    naturalCmp: naturalCmp,
};
