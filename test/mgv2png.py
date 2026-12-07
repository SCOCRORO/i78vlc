#!/usr/bin/env python3
"""mgv2png.py <frame file> [out.png] - one picture of mgu-render's MGVF frame file, and a summary.

MGVF (mgu-store/native/mgu-render/PROTOCOL.md, src/proto.h struct mgu_video_head): a 64-byte header
(magic "MGVF", version, w, h, seq, slot, nslot, matrix, full), then nslot I420 frames of w*h*3/2 bytes.
The writer stores slot then seq, so the slot the header names is the last picture committed. This reads
that slot and writes an RGB PNG (no PIL: zlib and struct only), plus the numbers that say whether it is a
picture at all (mean, spread, the share of black pixels).
"""
import struct
import sys
import zlib

HEAD = struct.Struct('<16I')


def chunk(t, d):
    c = t + d
    return struct.pack('>I', len(d)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)


def write_png(path, w, h, rgb):
    rows = b''.join(b'\x00' + rgb[y * w * 3:(y + 1) * w * 3] for y in range(h))
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n')
        f.write(chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)))
        f.write(chunk(b'IDAT', zlib.compress(rows, 6)))
        f.write(chunk(b'IEND', b''))


def clamp(v):
    return 0 if v < 0 else 255 if v > 255 else int(v)


def main():
    if len(sys.argv) < 2:
        sys.exit('usage: mgv2png.py <frame file> [out.png]')
    path = sys.argv[1]
    out = sys.argv[2] if len(sys.argv) > 2 else path + '.png'

    with open(path, 'rb') as f:
        buf = f.read()
    if len(buf) < 64:
        sys.exit('mgv2png: %s: too short for an MGVF header' % path)
    (magic, version, w, h, seq, slot, nslot, matrix, full, fmt) = HEAD.unpack_from(buf, 0)[:10]
    if magic != 0x4656474D:
        sys.exit('mgv2png: %s: not MGVF (magic %08x)' % (path, magic))
    if not (16 <= w <= 2048 and 16 <= h <= 2048 and 1 <= nslot <= 4):
        sys.exit('mgv2png: %s: header says %dx%d, %d slots' % (path, w, h, nslot))
    frame = w * h * 3 // 2
    need = 64 + nslot * frame
    if len(buf) < need:
        sys.exit('mgv2png: %s: %d bytes, header needs %d' % (path, len(buf), need))
    if slot >= nslot:
        sys.exit('mgv2png: %s: slot %d of %d' % (path, slot, nslot))

    base = 64 + slot * frame
    yp = buf[base:base + w * h]
    if fmt == 1:
        uvp = buf[base + w * h:base + frame]
    else:
        up = buf[base + w * h:base + w * h + w * h // 4]
        vp = buf[base + w * h + w * h // 4:base + frame]

    rgb = bytearray(w * h * 3)
    black = 0
    total = 0
    for y in range(h):
        for x in range(w):
            i = y * w + x
            yy = yp[i]
            if fmt == 1:
                uv_i = ((y // 2) * (w // 2) + x // 2) * 2
                uu = uvp[uv_i] - 128
                vv = uvp[uv_i + 1] - 128
            else:
                uu = up[(y // 2) * (w // 2) + x // 2] - 128
                vv = vp[(y // 2) * (w // 2) + x // 2] - 128
            c = yy if full else 1.164 * (yy - 16)
            if matrix == 1:
                r, g, b = clamp(c + 1.793 * vv), clamp(c - 0.213 * uu - 0.533 * vv), clamp(c + 2.112 * uu)
            else:
                r, g, b = clamp(c + 1.596 * vv), clamp(c - 0.391 * uu - 0.813 * vv), clamp(c + 2.018 * uu)
            o = i * 3
            rgb[o] = r
            rgb[o + 1] = g
            rgb[o + 2] = b
            total += 1
            if yy < 20:
                black += 1
    write_png(out, w, h, bytes(rgb))

    mean = sum(yp) / float(w * h)
    var = sum((v - mean) ** 2 for v in yp) / float(w * h)
    print('MGVF %dx%d fmt %s slot %d/%d seq %d matrix %d full %d; luma mean %.1f sd %.1f min %d max %d; '
          '%.1f%% black; %s' % (w, h, 'NV12' if fmt == 1 else 'I420', slot, nslot, seq, matrix, full,
                                mean, var ** 0.5, min(yp), max(yp), 100.0 * black / total, out))


if __name__ == '__main__':
    main()
