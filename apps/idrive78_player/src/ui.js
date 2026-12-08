'use strict';
/**
 * ui.js - Pure vector GPU UI (mgu-render/1) for iDrive 8 (2880x764 layer) and iDrive 7 (1796x632 embed).
 * FrontCCU-safe navigation: all controls reachable with TURN_CW / TURN_CCW / PRESS / BACK / EAST / SOUTH.
 * Node 8 compatible.
 */
const { Recorder } = require('./record.js');

const THEME = {
    bg: '#0B0F14',
    panel: '#121821',
    card: '#18212D',
    cardHi: '#212D3D',
    border: '#2A3748',
    accent: '#E4002B',
    accentSoft: '#3A1520',
    blue: '#2D8CFF',
    text: '#F4F6F9',
    muted: '#93A2B7',
    dim: '#5D6B80',
    osdBg: '#090D12D8',
    trackBg: '#2A3442',
    ok: '#22C55E',
};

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
    '\u0103': 'a', '\u00e2': 'a', '\u00ee': 'i', '\u0219': 's', '\u015f': 's', '\u021b': 't', '\u0163': 't',
    '\u0102': 'A', '\u00c2': 'A', '\u00ce': 'I', '\u0218': 'S', '\u015e': 'S', '\u021a': 'T', '\u0162': 'T',
    '\u2013': '-', '\u2014': '-', '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u201e': '"',
    '\u2026': '...', '\u00a0': ' ',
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
        const base = typeof ch.normalize === 'function' ? ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : '';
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

function renderFrame(state, boxW, boxH) {
    const isId8 = boxW >= 2400;
    const sc = isId8 ? 1.0 : (boxW / 1920);
    const px = function (v) { return Math.round(v * sc); };
    const rec = new Recorder(boxW, boxH, { textScale: 1 });
    const items = [];
    let pages = 1;

    function pushItem(id, x, y, w, h, act, r) {
        items.push({ id: id, x: x, y: y, w: w, h: h, act: act, r: r || px(12) });
    }

    function drawTextTop(str, x, topY, size, col, fam) {
        /* record.js rec.text(str, x, y, size, c, opts) expects y as the baseline (~0.82*size below the top) and
         * the family in opts.font; literal: our strings are already the words to show (no t() lookup). */
        rec.text(asciiText(str), x, topY + Math.round(size * 0.82), size, col, { font: fam || 'label', literal: true });
    }

    function drawFocus(x, y, w, h, r) {
        rec.strokeRoundRect(x - 2, y - 2, w + 4, h + 4, (r || px(12)) + 2, 4, THEME.accent);
        rec.strokeRoundRect(x + 1, y + 1, w - 2, h - 2, Math.max(2, (r || px(12)) - 1), 2, THEME.text);
    }

    const focusIdx = state.focusIdx || 0;

    if (state.screen === 'player') {
        rec.clear('#000000');
        const vAllowed = state.videoAllowed !== false;
        const vidId = state.videoId || 1;

        if (vAllowed && state.playing) {
            const vb = computeAspectBox(state.vw || 1920, state.vh || 1080, 0, 0, boxW, boxH, state.aspect || 'fit');
            if (state.aspect === 'fill') {
                rec.video(vidId, 0, 0, boxW, boxH, 0);
            } else {
                rec.video(vidId, vb.x, vb.y, vb.w, vb.h, 0);
            }
        } else {
            /* Podcast / Audio-Only Driving Mode Card */
            rec.fillRect(0, 0, boxW, boxH, THEME.bg);
            const cw = Math.min(boxW - px(160), px(1520));
            const ch = Math.min(boxH - px(120), px(460));
            const cx = Math.round((boxW - cw) / 2);
            const cy = Math.round((boxH - ch) / 2) - px(30);
            rec.roundRect(cx, cy, cw, ch, px(24), THEME.panel);
            rec.strokeRoundRect(cx, cy, cw, ch, px(24), 2, THEME.border);
            rec.roundRect(cx + px(40), cy + px(36), px(200), px(44), px(10), THEME.accentSoft);
            drawTextTop('AUDIO ONLY', cx + px(58), cy + px(44), px(24), THEME.accent, 'bold');
            drawTextTop(trunc(state.title || 'Media Player', 44), cx + px(40), cy + px(108), px(44), THEME.text, 'bold');
            const reason = !vAllowed ? 'Video oprit automat in mers - redare audio continua in difuzoare' : 'Mod Audio-Only activ';
            drawTextTop(reason, cx + px(40), cy + px(176), px(28), THEME.muted, 'label');
            const dur = state.dur || 0;
            const pos = state.pos || 0;
            const pct = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
            const bx = cx + px(40), by = cy + px(262), bw = cw - px(80), bh = px(14);
            rec.roundRect(bx, by, bw, bh, px(7), THEME.trackBg);
            if (pct > 0) rec.roundRect(bx, by, Math.max(px(14), Math.round(bw * pct)), bh, px(7), THEME.accent);
            drawTextTop(fmtTime(pos) + ' / ' + fmtTime(dur), bx, by + px(30), px(28), THEME.text, 'num');
            const info = (state.audioLabel || 'Audio') + (state.even ? '  |  DSP: EVEN +' + (state.gainDb || 0) + ' dB' : '');
            drawTextTop(info, bx + px(320), by + px(32), px(26), THEME.muted, 'label');
        }

        if (state.osdVisible !== false || !vAllowed) {
            /* Top bar */
            const topH = px(86);
            rec.fillRect(0, 0, boxW, topH, THEME.osdBg);
            drawTextTop(trunc(state.title || 'USB Video', 54), px(44), px(24), px(34), THEME.text, 'bold');
            const meta = (state.vw && state.vh ? (state.vw + 'x' + state.vh) : '') +
                         (state.hw ? '  HW' : '  SW') +
                         (state.nv12 ? ' NV12' : '') +
                         '  |  ' + (state.hmi || (isId8 ? 'ID8' : 'ID7'));
            drawTextTop(meta, boxW - px(460), px(29), px(24), THEME.muted, 'num');

            const logW = px(132), logX = boxW - logW - px(24), logY = px(14);
            rec.roundRect(logX, logY, logW, px(54), px(10), state.debugVisible ? THEME.accentSoft : THEME.card);
            rec.strokeRoundRect(logX, logY, logW, px(54), px(10), 1, state.debugVisible ? THEME.accent : THEME.border);
            drawTextTop(state.debugVisible ? 'LOG: ON' : 'LOG', logX + px(26), logY + px(13), px(23), THEME.text, 'bold');
            pushItem('debug', logX, logY, logW, px(54), { type: 'toggle_debug' }, px(10));

            if (state.audioPending || state.notice) {
                const message = state.audioPending ? 'Se pregateste redarea...' : state.notice;
                const nw = Math.min(boxW - px(120), px(1040));
                const nh = px(66);
                const nx = Math.round((boxW - nw) / 2);
                const ny = Math.round((boxH - nh) / 2);
                rec.roundRect(nx, ny, nw, nh, px(14), THEME.panel);
                rec.strokeRoundRect(nx, ny, nw, nh, px(14), 2, state.audioPending ? THEME.blue : THEME.accent);
                drawTextTop(trunc(message, isId8 ? 76 : 48), nx + px(26), ny + px(18), px(27), THEME.text, 'bold');
            }

            /* Bottom OSD controls */
            const osdH = px(176);
            const osdY = boxH - osdH;
            rec.fillRect(0, osdY, boxW, osdH, THEME.osdBg);

            /* Scrubber bar */
            const sx = px(44), sw = boxW - px(88), sy = osdY + px(22), sh = px(14);
            const dur = state.dur || 0;
            const pos = state.pos || 0;
            const pct = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
            rec.roundRect(sx, sy, sw, sh, px(7), THEME.trackBg);
            if (pct > 0) rec.roundRect(sx, sy, Math.max(px(14), Math.round(sw * pct)), sh, px(7), THEME.accent);
            const kx = sx + Math.round(sw * pct);
            rec.roundRect(kx - px(10), sy - px(5), px(20), px(24), px(10), THEME.text);
            pushItem('scrub', sx, sy - px(16), sw, px(46), { type: 'scrub', x: sx, w: sw }, px(8));

            drawTextTop(fmtTime(pos), sx, sy + px(22), px(24), THEME.text, 'num');
            drawTextTop(fmtTime(dur), sx + sw - px(100), sy + px(22), px(24), THEME.muted, 'num');
            const volPct = Math.round((typeof state.volume === 'number' ? state.volume : 1) * 100);
            drawTextTop('Volum ' + volPct + '%', Math.round(boxW / 2) - px(70), sy + px(22), px(24), THEME.text, 'num');

            /* Control buttons row */
            const btns = [
                { id: 'back', label: 'Lista', act: { type: 'back' } },
                { id: 'rw', label: '-10s', act: { type: 'seek_rel', delta: -10 } },
                { id: 'playpause', label: state.paused ? 'Play' : 'Pauza', act: { type: 'toggle_pause' }, primary: true },
                { id: 'ff', label: '+10s', act: { type: 'seek_rel', delta: 10 } },
                { id: 'vol_down', label: 'Vol -', act: { type: 'vol_rel', step: -1 } },
                { id: 'vol_up', label: 'Vol +', act: { type: 'vol_rel', step: 1 } },
                { id: 'audio', label: state.audioShort || 'Audio', act: { type: 'next_audio' } },
                { id: 'aspect', label: (state.aspect || 'fit').toUpperCase(), act: { type: 'next_aspect' } },
                { id: 'dsp', label: state.even ? ('DSP +' + (state.gainDb || 0) + 'dB') : 'DSP Off', act: { type: 'toggle_dsp' } },
                { id: 'vim', label: state.vim !== false ? 'VIM: ON' : 'VIM: OFF', act: { type: 'toggle_vim' } },
            ];
            const bw = Math.floor((sw - px(14) * (btns.length - 1)) / btns.length);
            const bh = px(68);
            const by = osdY + px(86);
            for (let i = 0; i < btns.length; i++) {
                const bx = sx + i * (bw + px(14));
                const b = btns[i];
                rec.roundRect(bx, by, bw, bh, px(12), b.primary ? THEME.accent : THEME.card);
                rec.strokeRoundRect(bx, by, bw, bh, px(12), 1, THEME.border);
                drawTextTop(b.label, bx + px(18), by + px(20), px(24), THEME.text, 'bold');
                pushItem(b.id, bx, by, bw, bh, b.act, px(12));
            }
        }

        if (state.debugVisible) drawDebugPanel(rec, state, boxW, boxH, sc, drawTextTop, THEME);
    } else {
        /* USB Media Browser Screen */
        rec.clear(THEME.bg);
        const pad = px(44);
        const headerH = px(108);

        rec.fillRect(0, 0, boxW, headerH, THEME.panel);
        rec.fillRect(0, headerH - 2, boxW, 2, THEME.border);
        rec.roundRect(pad, px(28), px(12), px(52), px(6), THEME.accent);
        drawTextTop('iDrive 7/8 Video Player', pad + px(28), px(31), px(38), THEME.text, 'bold');

        const refBtnW = px(200), refBtnH = px(56);
        const refX = boxW - pad - refBtnW, refY = px(26);
        rec.roundRect(refX, refY, refBtnW, refBtnH, px(12), THEME.card);
        rec.strokeRoundRect(refX, refY, refBtnW, refBtnH, px(12), 1, THEME.border);
        drawTextTop('Rescaneaza', refX + px(28), refY + px(13), px(26), THEME.text, 'bold');
        pushItem('refresh', refX, refY, refBtnW, refBtnH, { type: 'refresh' }, px(12));

        const dbgX = refX - px(150) - px(14);
        rec.roundRect(dbgX, refY, px(150), refBtnH, px(12), state.debugVisible ? THEME.accentSoft : THEME.card);
        rec.strokeRoundRect(dbgX, refY, px(150), refBtnH, px(12), 1, state.debugVisible ? THEME.accent : THEME.border);
        drawTextTop(state.debugVisible ? 'LOG: ON' : 'LOG', dbgX + px(30), refY + px(13), px(26), THEME.text, 'bold');
        pushItem('debug', dbgX, refY, px(150), refBtnH, { type: 'toggle_debug' }, px(12));

        /* The USB badge has to end left of the LOG button: it is drawn from its
         * left edge, so reserve the room the label needs rather than letting the
         * buttons paint over it. */
        const badge = (state.hmi || (isId8 ? 'ID8' : 'ID7')) + '  |  ' + (state.mountsCount || 0) + ' USB';
        drawTextTop(badge, dbgX - px(300), px(39), px(26), THEME.muted, 'num');

        const noticeH = state.notice ? px(68) : 0;
        const listY = headerH + px(24) + noticeH;
        const footerH = px(92);
        const listH = boxH - listY - footerH;
        const files = state.files || [];

        if (state.notice) {
            const ny = headerH + px(10);
            rec.roundRect(pad, ny, boxW - pad * 2, px(56), px(10), THEME.accentSoft);
            rec.strokeRoundRect(pad, ny, boxW - pad * 2, px(56), px(10), 1, THEME.accent);
            drawTextTop(trunc(state.notice, isId8 ? 110 : 64), pad + px(18), ny + px(13), px(23), THEME.text, 'label');
        }

        if (files.length === 0) {
            const ew = Math.min(boxW - pad * 2, px(1400));
            const eh = px(260);
            const ex = Math.round((boxW - ew) / 2);
            const ey = listY + Math.round((listH - eh) / 2);
            rec.roundRect(ex, ey, ew, eh, px(20), THEME.panel);
            rec.strokeRoundRect(ex, ey, ew, eh, px(20), 2, THEME.border);
            drawTextTop('Niciun fisier video gasit pe stick-ul USB', ex + px(48), ey + px(68), px(36), THEME.text, 'bold');
            drawTextTop('Conecteaza un stick FAT32 / exFAT / NTFS (/media/*) si apasa Rescaneaza.', ex + px(48), ey + px(132), px(26), THEME.muted, 'label');
        } else {
            const rowH = px(94);
            const gap = px(12);
            const perPage = Math.max(1, Math.floor((listH + gap) / (rowH + gap)));
            pages = Math.max(1, Math.ceil(files.length / perPage));
            /* never past the last page (Pagina > on it, or a shorter list after a rescan) */
            const page = Math.max(0, Math.min(pages - 1, state.page || 0));
            const start = page * perPage;
            const end = Math.min(files.length, start + perPage);

            for (let i = start; i < end; i++) {
                const f = files[i];
                const rowIdx = i - start;
                const ry = listY + rowIdx * (rowH + gap);
                const rw = boxW - pad * 2;
                rec.roundRect(pad, ry, rw, rowH, px(14), THEME.card);
                rec.strokeRoundRect(pad, ry, rw, rowH, px(14), 1, THEME.border);

                /* Left format pill */
                rec.roundRect(pad + px(18), ry + px(22), px(96), px(50), px(10), THEME.accentSoft);
                drawTextTop(String(f.ext || 'VID').toUpperCase(), pad + px(36), ry + px(34), px(24), THEME.accent, 'bold');

                /* Filename & metadata */
                drawTextTop(trunc(f.rel || f.name, isId8 ? 64 : 42), pad + px(134), ry + px(16), px(30), THEME.text, 'bold');
                const subText = (f.subs && f.subs.length > 0) ? ('  |  SUB (' + f.subs.length + ')') : '';
                const infoLine = (f.mount || 'USB') + '  |  ' + fmtBytes(f.size) + subText;
                drawTextTop(infoLine, pad + px(134), ry + px(54), px(22), THEME.muted, 'label');

                if (f.resumePos > 5 && f.resumeDur > 0) {
                    const rtxt = 'Reluare ' + fmtTime(f.resumePos);
                    drawTextTop(rtxt, pad + rw - px(240), ry + px(34), px(24), THEME.ok, 'num');
                }

                pushItem('file_' + i, pad, ry, rw, rowH, { type: 'play_idx', index: i }, px(14));
            }
        }

        /* Footer bar (page controls + audio/DSP quick toggle) */
        const fy = boxH - footerH + px(12);
        const fbh = px(64);
        const prevX = pad, fbw = px(200);
        rec.roundRect(prevX, fy, fbw, fbh, px(12), THEME.panel);
        rec.strokeRoundRect(prevX, fy, fbw, fbh, px(12), 1, THEME.border);
        drawTextTop('< Pagina', prevX + px(40), fy + px(18), px(26), THEME.text, 'bold');
        pushItem('prev_page', prevX, fy, fbw, fbh, { type: 'page', delta: -1 }, px(12));

        const nextX = prevX + fbw + px(16);
        rec.roundRect(nextX, fy, fbw, fbh, px(12), THEME.panel);
        rec.strokeRoundRect(nextX, fy, fbw, fbh, px(12), 1, THEME.border);
        drawTextTop('Pagina >', nextX + px(40), fy + px(18), px(26), THEME.text, 'bold');
        pushItem('next_page', nextX, fy, fbw, fbh, { type: 'page', delta: 1 }, px(12));
        if (pages > 1) {
            const pg = Math.max(0, Math.min(pages - 1, state.page || 0));
            drawTextTop((pg + 1) + ' / ' + pages, nextX + fbw + px(24), fy + px(18), px(26), THEME.muted, 'num');
        }

        const vimX = boxW - pad - px(320) - px(16) - px(220);
        rec.roundRect(vimX, fy, px(220), fbh, px(12), state.vim !== false ? THEME.accentSoft : THEME.panel);
        rec.strokeRoundRect(vimX, fy, px(220), fbh, px(12), 1, state.vim !== false ? THEME.accent : THEME.border);
        drawTextTop(state.vim !== false ? 'VIM: ON' : 'VIM: OFF', vimX + px(44), fy + px(18), px(26), THEME.text, 'bold');
        pushItem('browser_vim', vimX, fy, px(220), fbh, { type: 'toggle_vim' }, px(12));

        const dspX = boxW - pad - px(320);
        rec.roundRect(dspX, fy, px(320), fbh, px(12), THEME.panel);
        rec.strokeRoundRect(dspX, fy, px(320), fbh, px(12), 1, THEME.border);
        drawTextTop(state.even ? ('DSP Auto: +' + (state.gainDb || 0) + 'dB') : 'DSP Auto: Off', dspX + px(34), fy + px(18), px(26), THEME.text, 'bold');
        pushItem('browser_dsp', dspX, fy, px(320), fbh, { type: 'toggle_dsp' }, px(12));
    }

    if (state.debugVisible && state.screen !== 'player') drawDebugPanel(rec, state, boxW, boxH, sc, drawTextTop, THEME);

    /* focusId: a control to focus by name on this frame (e.g. Play/Pause when a file starts), whatever its index. */
    let focusOut = focusIdx;
    if (state.focusId) {
        for (let i = 0; i < items.length; i++) {
            if (items[i].id === state.focusId) { focusOut = i; break; }
        }
    }

    if (items.length > 0) {
        const fi = Math.max(0, Math.min(items.length - 1, focusOut));
        const it = items[fi];
        drawFocus(it.x, it.y, it.w, it.h, it.r);
    }

    return { rec: rec, items: items, focusIdx: focusOut, pages: pages };
}

/* The diagnostic overlay stays below the screen's header / top bar, so the LOG
 * button that toggles it is never covered by it. */
function debugPanelLayout(screen, boxW, boxH, sc) {
    const px = function (v) { return Math.round(v * sc); };
    const w = Math.min(boxW - px(48), px(1120));
    const y = screen === 'player' ? px(96) : px(132);
    const h = Math.min(boxH - y - px(24), px(390));
    return { x: boxW - w - px(24), y: y, w: w, h: h };
}

function drawDebugPanel(rec, state, boxW, boxH, sc, drawTextTop, theme) {
    const px = function (v) { return Math.round(v * sc); };
    const p = debugPanelLayout(state.screen, boxW, boxH, sc);
    const x = p.x, y = p.y, w = p.w, h = p.h;
    rec.roundRect(x, y, w, h, px(14), '#080C12EE');
    rec.strokeRoundRect(x, y, w, h, px(14), 2, theme.blue);
    drawTextTop('DIAGNOSTIC LOG  |  ' + (state.hmi || 'MGU') + (state.appVersion ? '  |  v' + state.appVersion : ''), x + px(22), y + px(16), px(24), theme.blue, 'bold');
    const lines = (state.debugLogs || []).slice(-7);
    if (!lines.length) lines.push('Waiting for lifecycle events...');
    for (let i = 0; i < lines.length; i++) {
        drawTextTop(lines[i], x + px(22), y + px(56 + i * 42), px(20), theme.text, 'label');
    }
    drawTextTop('Press LOG to close', x + px(22), y + h - px(34), px(17), theme.muted, 'label');
}

module.exports = {
    THEME: THEME,
    fmtTime: fmtTime,
    fmtBytes: fmtBytes,
    computeAspectBox: computeAspectBox,
    debugPanelLayout: debugPanelLayout,
    renderFrame: renderFrame,
    asciiText: asciiText,
};
