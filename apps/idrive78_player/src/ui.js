'use strict';
/**
 * ui.js - SCOC Video: pure vector GPU UI (mgu-render/1) for iDrive 8 (2880x764 layer) and iDrive 7 (1796x632 layer).
 * Branding follows scoc.ro (BMW Digital Performance): near-black surfaces, the M stripe colours (blue, cyan, red)
 * and the SCOC wordmark whose O is a gauge. FrontCCU-safe navigation: every control is reachable with TURN_CW /
 * TURN_CCW / PRESS / BACK / EAST / SOUTH (AGENTS.md 4). Node 8 compatible.
 */
const { Recorder } = require('./record.js');

const BRAND = 'SCOC';
const PRODUCT = 'VIDEO';

/* scoc.ro: --bg-primary #070708, --bg-surface #111317, --bg-elevated #171a21, text #f4f5f7, borders #f4f4f2 at 8 % /
 * 16 %, --m-blue #0066b1, --m-cyan #00a0e9, --m-red #e4002b. */
const THEME = {
    bg: '#070708',
    surface: '#111317',
    card: '#171A21',
    cardHi: '#1F2430',
    border: '#F4F4F214',
    borderStrong: '#F4F4F229',
    text: '#F4F5F7',
    muted: '#9AA3B2',
    dim: '#5F6878',
    blue: '#0066B1',
    cyan: '#00A0E9',
    cyanSoft: '#00A0E926',
    red: '#E4002B',
    redSoft: '#E4002B2E',
    track: '#F4F4F21F',
    ok: '#34D399',
    okSoft: '#34D3991F',
    osd: '#070708',
    /* kept for callers of the old names */
    accent: '#E4002B',
    accentSoft: '#E4002B2E',
    panel: '#111317',
};
const M_RAMP = [THEME.blue, THEME.cyan, THEME.red];

function fmtTime(sec) {
    if (!(sec >= 0) || !isFinite(sec)) return '0:00';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = function (n) { return n < 10 ? '0' + n : String(n); };
    return h > 0 ? (h + ':' + pad(m) + ':' + pad(r)) : (m + ':' + pad(r));
}

function fmtBytes(b) {
    if (!(b >= 0)) return '';
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
    if (b >= 1048576) return (b / 1048576).toFixed(0) + ' MB';
    return Math.round(b / 1024) + ' KB';
}

/* The baked atlases hold ASCII (and a few symbols) only: Romanian and other accented letters in file names would
 * draw as '?'. Show them without their marks (s for ș, a for ă, ...), and plain punctuation for typographic ones. */
const FOLD = {
    'ă': 'a', 'â': 'a', 'î': 'i', 'ș': 's', 'ş': 's', 'ț': 't', 'ţ': 't',
    'Ă': 'A', 'Â': 'A', 'Î': 'I', 'Ș': 'S', 'Ş': 'S', 'Ț': 'T', 'Ţ': 'T',
    '–': '-', '—': '-', '‘': "'", '’': "'", '“': '"', '”': '"', '„': '"',
    '…': '...', ' ': ' ',
};
function asciiText(s) {
    s = String(s == null ? '' : s);
    if (!/[^\x20-\x7e]/.test(s)) return s;
    let out = '';
    for (const ch of s) {
        if (FOLD[ch] !== undefined) { out += FOLD[ch]; continue; }
        const code = ch.codePointAt(0);
        if (code >= 0x20 && code <= 0x7e) { out += ch; continue; }
        /* other accented Latin letters: the base letter (NFD splits off the mark) */
        const base = typeof ch.normalize === 'function' ? ch.normalize('NFD').replace(/[̀-ͯ]/g, '') : '';
        out += /^[\x20-\x7e]+$/.test(base) ? base : (code === 0xb0 || code === 0xb1 || code === 0xb7 || code === 0xd7 ? ch : '?');
    }
    return out;
}

function trunc(s, maxLen) {
    s = String(s || '');
    return s.length > maxLen ? s.slice(0, maxLen - 3) + '...' : s;
}

function computeAspectBox(vw, vh, bx, by, bw, bh, mode) {
    if (!(vw > 0 && vh > 0) || mode === 'fill') return { x: bx, y: by, w: bw, h: bh };
    let ratio = vw / vh;
    if (mode === '16_9') ratio = 16 / 9;
    else if (mode === '4_3') ratio = 4 / 3;
    const boxRatio = bw / bh;
    if (ratio > boxRatio) {
        const h = Math.round(bw / ratio);
        return { x: bx, y: by + Math.round((bh - h) / 2), w: bw, h: h };
    }
    const w = Math.round(bh * ratio);
    return { x: bx + Math.round((bw - w) / 2), y: by, w: w, h: bh };
}

/* ---------- SCOC wordmark (scoc.ro's header SVG: viewBox -8 0 230 64, skewX(-10) translate(6 0)) ---------- */
const SKEW = Math.tan(-10 * Math.PI / 180);
const LOGO_W = 230; /* in logo units; 64 units high */
const LOGO_STROKES = [
    [[40, 4.5], [4.5, 4.5], [4.5, 32], [35.5, 32], [35.5, 59.5], [0, 59.5]],   /* S */
    [[89, 4.5], [54.5, 4.5], [54.5, 59.5], [89, 59.5]],                        /* C */
    [[214, 4.5], [176.5, 4.5], [176.5, 59.5], [214, 59.5]],                    /* C */
];

/** The SCOC wordmark, h px high with its top-left at x, y; returns its width. The O is the gauge: an M-gradient
 *  arc with a white needle. Strokes are mitred like the SVG: each straight segment a skewed quad. */
function drawLogo(rec, x, y, h, color) {
    const u = h / 64;
    const T = function (px, py) { return [x + (px + 14 + SKEW * py) * u, y + py * u]; };
    const hw = 4.5;
    for (let s = 0; s < LOGO_STROKES.length; s++) {
        const pts = LOGO_STROKES[s];
        for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1], b = pts[i];
            const dx = Math.sign(b[0] - a[0]), dy = Math.sign(b[1] - a[1]);
            /* joints get the half width on both segments (a mitred corner); the free ends stay butt */
            const ea = i > 1 ? hw : 0, eb = i < pts.length - 1 ? hw : 0;
            const ax = a[0] - dx * ea, ay = a[1] - dy * ea, bx = b[0] + dx * eb, by = b[1] + dy * eb;
            const nx = -dy * hw, ny = dx * hw;
            rec.quad([T(ax + nx, ay + ny), T(bx + nx, by + ny), T(bx - nx, by - ny), T(ax - nx, ay - ny)], color || THEME.text);
        }
    }
    const c = T(130, 32);
    drawGauge(rec, c[0], c[1], 27.5 * u, 9 * u, T(145, 17));
    return LOGO_W * u;
}

/** The gauge alone (the O of SCOC, the favicon): centre cx, cy, mid radius r, stroke sw; tip = needle end. */
function drawGauge(rec, cx, cy, r, sw, tip) {
    rec.arc(cx, cy, r - sw / 2, r + sw / 2, -135, 135, THEME.cyan, { ramp: M_RAMP, rampFrom: -135, rampTo: 135 });
    const t = tip || [cx + r * 0.55, cy - r * 0.55];
    rec.line(cx, cy, t[0], t[1], sw * 0.56, '#F4F4F2');
    rec.circle(cx, cy, sw * 0.56, '#F4F4F2');
}

/** The M stripe: blue | cyan | red, side by side. */
function drawMStripe(rec, x, y, w, h) {
    const third = w / 3;
    rec.fillRect(x, y, third, h, THEME.blue);
    rec.fillRect(x + third, y, third, h, THEME.cyan);
    rec.fillRect(x + 2 * third, y, w - 2 * third, h, THEME.red);
}

function renderFrame(state, boxW, boxH) {
    const isId8 = boxW >= 2400;
    const sc = isId8 ? 1.0 : (boxW / 1920);
    const px = function (v) { return Math.round(v * sc); };
    const rec = new Recorder(boxW, boxH, { textScale: 1 });
    const items = [];
    let pages = 1;

    function pushItem(id, x, y, w, h, act, r) {
        items.push({ id: id, x: x, y: y, w: w, h: h, act: act, r: r || px(14) });
    }

    /* record.js rec.text(str, x, y, size, c, opts): y is the baseline (~0.82*size below the top), the family goes
     * in opts.font; literal: our strings are already the words to show (no t() lookup). */
    function text(str, x, topY, size, col, fam, align) {
        return rec.text(asciiText(str), x, topY + Math.round(size * 0.82), size, col,
            { font: fam || 'label', literal: true, align: align });
    }
    function textW(str, size, fam) { return rec.textWidth(asciiText(str), size, { font: fam || 'label', literal: true }); }

    /** A button: surface, border, centred label (or a drawn icon), registered for touch and the controller. */
    function button(id, x, y, w, h, label, act, kind) {
        const r = px(14);
        const primary = kind === 'primary', active = kind === 'active';
        rec.roundRect(x, y, w, h, r, primary ? THEME.red : (active ? THEME.cyanSoft : THEME.card));
        rec.strokeRoundRect(x, y, w, h, r, 1, primary ? THEME.red : (active ? THEME.cyan : THEME.borderStrong));
        if (typeof label === 'function') label(x, y, w, h);
        else text(label, x + w / 2, y + Math.round((h - px(26)) / 2), px(26), THEME.text, 'bold', 'center');
        pushItem(id, x, y, w, h, act, r);
    }

    function drawFocus(it) {
        const r = it.r || px(14);
        rec.strokeRoundRect(it.x - px(4), it.y - px(4), it.w + px(8), it.h + px(8), r + px(4), px(3), THEME.cyan);
    }

    const focusIdx = state.focusIdx || 0;

    if (state.screen === 'player') {
        renderPlayer();
    } else {
        renderBrowser();
    }

    if (state.debugVisible) drawDebugPanel(rec, state, boxW, boxH, sc, text, THEME);

    /* focusId: a control to focus by name on this frame (e.g. Play/Pause when a file starts), whatever its index. */
    let focusOut = focusIdx;
    if (state.focusId) {
        for (let i = 0; i < items.length; i++) {
            if (items[i].id === state.focusId) { focusOut = i; break; }
        }
    }
    if (items.length > 0) drawFocus(items[Math.max(0, Math.min(items.length - 1, focusOut))]);

    return { rec: rec, items: items, focusIdx: focusOut, pages: pages };

    /* ---------------- player ---------------- */
    function renderPlayer() {
        rec.clear('#000000');
        const vAllowed = state.videoAllowed !== false;
        if (vAllowed && state.playing) {
            const vb = computeAspectBox(state.vw || 1920, state.vh || 1080, 0, 0, boxW, boxH, state.aspect || 'fit');
            rec.video(state.videoId || 1, vb.x, vb.y, vb.w, vb.h, 0);
        } else {
            drawAudioOnlyCard();
        }
        if (state.osdVisible === false && vAllowed) return;

        /* top: title, stream info, LOG - over a fade so the picture shows through */
        const topH = px(110);
        rec.gradientRect(0, 0, boxW, topH, [[0, THEME.osd + 'EB'], [1, THEME.osd + '00']]);
        drawLogo(rec, px(44), px(26), px(30));
        const logoW = Math.round(LOGO_W * px(30) / 64);
        rec.fillRect(px(44) + logoW + px(22), px(26), Math.max(1, px(2)), px(30), THEME.borderStrong);
        text(trunc(state.title || 'Video', isId8 ? 70 : 44), px(44) + logoW + px(44), px(24), px(34), THEME.text, 'bold');

        const logW = px(120), logH = px(52), logX = boxW - logW - px(28), logY = px(16);
        button('debug', logX, logY, logW, logH, state.debugVisible ? 'LOG' : 'LOG', { type: 'toggle_debug' },
            state.debugVisible ? 'active' : '');
        const meta = (state.vw && state.vh ? (state.vw + 'x' + state.vh) : '') + (state.hw ? '  HW' : '  SW') +
            (state.nv12 ? ' NV12' : '');
        text(meta, logX - px(24), px(30), px(24), THEME.muted, 'num', 'right');

        if (state.audioPending || state.notice) {
            const message = state.audioPending ? 'Se pregateste redarea...' : state.notice;
            const nw = Math.min(boxW - px(160), px(1080)), nh = px(72);
            const nx = Math.round((boxW - nw) / 2), ny = Math.round((boxH - nh) / 2) - px(20);
            rec.roundRect(nx, ny, nw, nh, px(16), THEME.surface + 'F2');
            rec.strokeRoundRect(nx, ny, nw, nh, px(16), 1, THEME.borderStrong);
            rec.roundRect(nx, ny, px(6), nh, px(3), state.audioPending ? THEME.cyan : THEME.red);
            text(trunc(message, isId8 ? 76 : 50), nx + nw / 2, ny + px(21), px(28), THEME.text, 'bold', 'center');
        }

        /* bottom: progress, times, volume, the controls - over a fade */
        const osdH = px(200);
        const osdY = boxH - osdH;
        rec.gradientRect(0, osdY - px(70), boxW, px(70), [[0, THEME.osd + '00'], [1, THEME.osd + 'C8']]);
        rec.fillRect(0, osdY, boxW, osdH, THEME.osd + 'C8');

        const sx = px(44), sw = boxW - px(88), sy = osdY + px(22), sh = px(10);
        const dur = state.dur || 0, pos = state.pos || 0;
        const pct = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
        rec.roundRect(sx, sy, sw, sh, sh / 2, THEME.track);
        /* the M gradient spans the whole track, so its colours stay where they are as the film advances */
        if (pct > 0) rec.rampRect(sx, sy, Math.max(sh, Math.round(sw * pct)), sh, sh / 2, M_RAMP, sx, sw);
        const kx = sx + Math.round(sw * pct);
        rec.circle(kx, sy + sh / 2, px(13), THEME.text);
        rec.circle(kx, sy + sh / 2, px(5), pct > 0.66 ? THEME.red : (pct > 0.33 ? THEME.cyan : THEME.blue));
        pushItem('scrub', sx, sy - px(18), sw, px(46), { type: 'scrub', x: sx, w: sw }, px(8));

        const ty = sy + px(26);
        text(fmtTime(pos), sx, ty, px(26), THEME.text, 'num');
        text(dur > 0 ? fmtTime(dur) : '--:--', sx + sw, ty, px(26), THEME.muted, 'num', 'right');
        /* volume: label and a small bar, centred */
        const vol = typeof state.volume === 'number' ? Math.max(0, Math.min(1, state.volume)) : 1;
        const vbW = px(150), vbH = px(8);
        const vLabel = 'VOL ' + Math.round(vol * 100) + '%';
        const vlW = textW(vLabel, px(24), 'num');
        const vx = Math.round(boxW / 2 - (vlW + px(16) + vbW) / 2);
        text(vLabel, vx, ty + px(1), px(24), THEME.muted, 'num');
        rec.roundRect(vx + vlW + px(16), ty + px(11), vbW, vbH, vbH / 2, THEME.track);
        if (vol > 0) rec.roundRect(vx + vlW + px(16), ty + px(11), Math.max(vbH, Math.round(vbW * vol)), vbH, vbH / 2, THEME.cyan);

        const btns = [
            { id: 'back', label: '< Lista', act: { type: 'back' } },
            { id: 'rw', label: '-10s', act: { type: 'seek_rel', delta: -10 } },
            { id: 'playpause', label: playPauseIcon, act: { type: 'toggle_pause' }, kind: 'primary' },
            { id: 'ff', label: '+10s', act: { type: 'seek_rel', delta: 10 } },
            { id: 'vol_down', label: 'Vol -', act: { type: 'vol_rel', step: -1 } },
            { id: 'vol_up', label: 'Vol +', act: { type: 'vol_rel', step: 1 } },
            { id: 'audio', label: state.audioShort || 'Audio', act: { type: 'next_audio' } },
            { id: 'aspect', label: aspectLabel(state.aspect), act: { type: 'next_aspect' } },
            { id: 'fullscreen', label: fullscreenIcon, act: { type: 'toggle_fullscreen' }, kind: state.fullscreen ? 'active' : '' },
            { id: 'dsp', label: state.even ? ('DSP +' + (state.gainDb || 0)) : 'DSP Off', act: { type: 'toggle_dsp' },
                kind: state.even ? 'active' : '' },
        ];
        const gap = px(14);
        const bw = Math.floor((sw - gap * (btns.length - 1)) / btns.length);
        const bh = px(76);
        const by = osdY + px(100);
        for (let i = 0; i < btns.length; i++) {
            const b = btns[i];
            button(b.id, sx + i * (bw + gap), by, bw, bh, b.label, b.act, b.kind);
        }
    }

    /** Four corners: pointing out (go full screen), or in while full screen is on (back to the app area). */
    function fullscreenIcon(x, y, w, h) {
        const s = px(30), cx = x + w / 2, cy = y + h / 2, arm = s * 0.36, t = Math.max(2, px(4));
        const col = state.fullscreen ? THEME.cyan : THEME.text;
        [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (d) {
            /* the corner's point: on the box's edge (out) or pulled to the middle (in) */
            const inward = !!state.fullscreen;
            const px0 = cx + d[0] * (inward ? s * 0.16 : s * 0.5), py0 = cy + d[1] * (inward ? s * 0.16 : s * 0.5);
            const ax = inward ? d[0] : -d[0], ay = inward ? d[1] : -d[1];
            const hx = ax > 0 ? px0 : px0 - arm, vy = ay > 0 ? py0 : py0 - arm;
            rec.fillRect(hx, py0 - t / 2, arm, t, col);
            rec.fillRect(px0 - t / 2, vy, t, arm, col);
        });
    }

    function playPauseIcon(x, y, w, h) {
        const s = px(30), cx = x + w / 2, cy = y + h / 2;
        if (state.paused) {
            /* play: a triangle pointing right */
            rec.quad([[cx - s * 0.42, cy - s * 0.55], [cx + s * 0.58, cy], [cx + s * 0.58, cy], [cx - s * 0.42, cy + s * 0.55]], THEME.text);
        } else {
            const bw2 = s * 0.28;
            rec.roundRect(cx - s * 0.42, cy - s * 0.5, bw2, s, px(3), THEME.text);
            rec.roundRect(cx + s * 0.42 - bw2, cy - s * 0.5, bw2, s, px(3), THEME.text);
        }
    }

    function drawAudioOnlyCard() {
        rec.fillRect(0, 0, boxW, boxH, THEME.bg);
        const cw = Math.min(boxW - px(200), px(1500));
        const ch = Math.min(boxH - px(320), px(250));
        const cx = Math.round((boxW - cw) / 2);
        const cy = Math.max(px(110), Math.round((boxH - px(200) - ch) / 2));
        rec.roundRect(cx, cy, cw, ch, px(24), THEME.surface);
        rec.strokeRoundRect(cx, cy, cw, ch, px(24), 1, THEME.border);
        drawGauge(rec, cx + px(110), cy + ch / 2, px(56), px(16));
        const tx = cx + px(220);
        const top = cy + Math.round((ch - px(138)) / 2);
        text('AUDIO', tx, top, px(22), THEME.cyan, 'bold');
        text(trunc(state.title || 'Video', isId8 ? 54 : 34), tx, top + px(38), px(42), THEME.text, 'bold');
        const dur = state.dur || 0, pos = state.pos || 0;
        text(fmtTime(pos) + ' / ' + fmtTime(dur) + (state.audioLabel ? '   ' + state.audioLabel : ''),
            tx, top + px(104), px(26), THEME.muted, 'num');
    }

    /* ---------------- browser ---------------- */
    function renderBrowser() {
        rec.clear(THEME.bg);
        const pad = px(44);
        const headerH = px(112);

        /* header: SCOC | VIDEO, USB status, LOG, Rescaneaza; the M stripe under the logo */
        rec.fillRect(0, 0, boxW, headerH, THEME.surface);
        rec.fillRect(0, headerH - 1, boxW, 1, THEME.border);
        const logoH = px(40);
        const logoW = drawLogo(rec, pad, Math.round((headerH - logoH) / 2) - px(2), logoH);
        rec.fillRect(pad + logoW + px(26), px(34), Math.max(1, px(2)), px(40), THEME.borderStrong);
        text(PRODUCT, pad + logoW + px(52), px(33), px(40), THEME.text, 'light');
        drawMStripe(rec, pad, headerH - px(5), px(150), px(5));

        const refW = px(220), btnH = px(60), refX = boxW - pad - refW, btnY = Math.round((headerH - btnH) / 2);
        button('refresh', refX, btnY, refW, btnH, 'Rescaneaza', { type: 'refresh' });
        const logW = px(120), logX = refX - px(16) - logW;
        button('debug', logX, btnY, logW, btnH, 'LOG', { type: 'toggle_debug' }, state.debugVisible ? 'active' : '');
        const files = state.files || [];
        const mounts = state.mountsCount || 0;
        const status = (mounts ? mounts + ' USB' : 'Fara USB') + (files.length ? '  ·  ' + files.length + (files.length === 1 ? ' fisier' : ' fisiere') : '');
        rec.circle(logX - px(36) - textW(status, px(26), 'num') - px(16), headerH / 2, px(6), mounts ? THEME.ok : THEME.dim);
        text(status, logX - px(36), Math.round(headerH / 2 - px(13)), px(26), THEME.muted, 'num', 'right');

        const noticeH = state.notice ? px(72) : 0;
        const listY = headerH + px(22) + noticeH;
        const footerH = px(96);
        const listH = boxH - listY - footerH;

        if (state.notice) {
            const ny = headerH + px(14);
            rec.roundRect(pad, ny, boxW - pad * 2, px(58), px(12), THEME.redSoft);
            rec.roundRect(pad, ny, px(6), px(58), px(3), THEME.red);
            text(trunc(state.notice, isId8 ? 110 : 64), pad + px(24), ny + px(16), px(24), THEME.text, 'label');
        }

        if (files.length === 0) {
            const ew = Math.min(boxW - pad * 2, px(1300));
            const eh = Math.min(listH - px(10), px(270));
            const ex = Math.round((boxW - ew) / 2);
            const ey = listY + Math.round((listH - eh) / 2);
            rec.roundRect(ex, ey, ew, eh, px(24), THEME.surface);
            rec.strokeRoundRect(ex, ey, ew, eh, px(24), 1, THEME.border);
            drawGauge(rec, ex + px(130), ey + eh / 2 + px(8), px(62), px(18));
            text('Niciun video pe stick', ex + px(250), ey + eh / 2 - px(52), px(40), THEME.text, 'bold');
            text('Conecteaza un stick USB (FAT32, exFAT sau NTFS) si apasa Rescaneaza.', ex + px(250), ey + eh / 2 + px(8),
                px(26), THEME.muted, 'label');
        } else {
            const rowH = px(98);
            const gap = px(12);
            const perPage = Math.max(1, Math.floor((listH + gap) / (rowH + gap)));
            pages = Math.max(1, Math.ceil(files.length / perPage));
            /* never past the last page (Pagina > on it, or a shorter list after a rescan) */
            const page = Math.max(0, Math.min(pages - 1, state.page || 0));
            const start = page * perPage;
            const end = Math.min(files.length, start + perPage);
            const rw = boxW - pad * 2;
            for (let i = start; i < end; i++) {
                const f = files[i];
                const ry = listY + (i - start) * (rowH + gap);
                rec.roundRect(pad, ry, rw, rowH, px(16), THEME.card);
                rec.strokeRoundRect(pad, ry, rw, rowH, px(16), 1, THEME.border);

                /* format tile */
                const tile = px(66), tx = pad + px(16), ty = ry + Math.round((rowH - tile) / 2);
                rec.roundRect(tx, ty, tile, tile, px(12), THEME.cyanSoft);
                text(String(f.ext || 'vid').toUpperCase().slice(0, 4), tx + tile / 2, ty + px(21), px(22), THEME.cyan, 'bold', 'center');

                const nx = tx + tile + px(22);
                text(trunc(f.rel || f.name, isId8 ? 80 : 46), nx, ry + px(18), px(30), THEME.text, 'bold');
                const meta = [f.mount || 'USB', fmtBytes(f.size)];
                if (f.subs && f.subs.length) meta.push('SUB ' + f.subs.length);
                text(meta.join('  ·  '), nx, ry + px(58), px(22), THEME.muted, 'label');

                if (f.resumePos > 5 && f.resumeDur > 0) {
                    const label = 'Reluare ' + fmtTime(f.resumePos);
                    const cw = textW(label, px(22), 'num') + px(32), chH = px(40);
                    const cx2 = pad + rw - px(20) - cw, cy2 = ry + Math.round((rowH - chH) / 2) - px(4);
                    rec.roundRect(cx2, cy2, cw, chH, chH / 2, THEME.okSoft);
                    text(label, cx2 + cw / 2, cy2 + px(9), px(22), THEME.ok, 'num', 'center');
                    /* how much was watched: a thin M bar along the row's bottom */
                    const frac = Math.max(0, Math.min(1, f.resumePos / f.resumeDur));
                    const bx = pad + px(16), bw2 = rw - px(32), bY = ry + rowH - px(7);
                    rec.roundRect(bx, bY, bw2, px(3), px(1), THEME.track);
                    rec.rampRect(bx, bY, Math.max(px(3), Math.round(bw2 * frac)), px(3), px(1), M_RAMP, bx, bw2);
                }
                pushItem('file_' + i, pad, ry, rw, rowH, { type: 'play_idx', index: i }, px(16));
            }
        }

        /* footer: pages, page count, audio DSP */
        const fy = boxH - footerH + px(16);
        const fbh = px(64), fbw = px(210);
        button('prev_page', pad, fy, fbw, fbh, '< Pagina', { type: 'page', delta: -1 });
        button('next_page', pad + fbw + px(16), fy, fbw, fbh, 'Pagina >', { type: 'page', delta: 1 });
        if (pages > 1) {
            const pg = Math.max(0, Math.min(pages - 1, state.page || 0));
            text((pg + 1) + ' / ' + pages, pad + fbw * 2 + px(44), fy + px(18), px(28), THEME.muted, 'num');
        }
        const dspW = px(330);
        button('browser_dsp', boxW - pad - dspW, fy, dspW, fbh,
            state.even ? ('Sunet DSP  +' + (state.gainDb || 0) + ' dB') : 'Sunet DSP  Off', { type: 'toggle_dsp' },
            state.even ? 'active' : '');
    }
}

function aspectLabel(a) {
    return { fit: 'Fit', fill: 'Fill', '16_9': '16:9', '4_3': '4:3' }[a || 'fit'] || 'Fit';
}

/* The diagnostic overlay stays below the screen's header / top bar, so the LOG
 * button that toggles it is never covered by it. */
function debugPanelLayout(screen, boxW, boxH, sc) {
    const px = function (v) { return Math.round(v * sc); };
    const w = Math.min(boxW - px(48), px(1180));
    const y = screen === 'player' ? px(96) : px(132);
    const h = Math.min(boxH - y - px(24), px(390));
    return { x: boxW - w - px(24), y: y, w: w, h: h };
}

function drawDebugPanel(rec, state, boxW, boxH, sc, text, theme) {
    const px = function (v) { return Math.round(v * sc); };
    const p = debugPanelLayout(state.screen, boxW, boxH, sc);
    const x = p.x, y = p.y, w = p.w, h = p.h;
    rec.roundRect(x, y, w, h, px(16), '#070708F2');
    rec.strokeRoundRect(x, y, w, h, px(16), 1, theme.borderStrong);
    rec.roundRect(x, y + px(16), px(5), px(30), px(2), theme.cyan);
    text('DIAGNOSTIC  ·  ' + (state.hmi || 'MGU') + (state.appVersion ? '  ·  v' + state.appVersion : ''),
        x + px(24), y + px(18), px(24), theme.cyan, 'bold');
    const lines = (state.debugLogs || []).slice(-7);
    if (!lines.length) lines.push('Waiting for lifecycle events...');
    for (let i = 0; i < lines.length; i++) {
        text(lines[i], x + px(24), y + px(60 + i * 42), px(20), theme.text, 'label');
    }
    text('LOG inchide panoul', x + px(24), y + h - px(36), px(18), theme.dim, 'label');
}

module.exports = {
    BRAND: BRAND,
    PRODUCT: PRODUCT,
    THEME: THEME,
    fmtTime: fmtTime,
    fmtBytes: fmtBytes,
    computeAspectBox: computeAspectBox,
    debugPanelLayout: debugPanelLayout,
    renderFrame: renderFrame,
    asciiText: asciiText,
    drawLogo: drawLogo,
};
