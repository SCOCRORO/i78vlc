#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MGU_RENDER_DIR="${MGU_RENDER_DIR:-/home/rnz/Projects/scoc-store/native/mgu-render}"
OUT="$ROOT/test/out"
mkdir -p "$OUT"

if [[ ! -d "$MGU_RENDER_DIR" ]]; then
    echo "ERROR: mgu-render not found at $MGU_RENDER_DIR" >&2
    exit 1
fi

echo "== [1/4] Node 8.16.2 unit tests + ID8/ID7 replay generation"
docker run --rm --platform linux/amd64 \
    -v "$ROOT:/w" -w /w \
    -u "$(id -u):$(id -g)" \
    node:8.16.2-stretch \
    sh -c 'node /w/test/e2e_id8_id7_test.js /w/test/out && node /w/test/online_host_lifecycle_test.js && node /w/test/car_audio_resilience_test.js && node /w/test/play_start_test.js && node /w/test/daemon_test.js'

echo "== [2/4] Ensuring mgu-render-test Docker image"
if ! docker image inspect mgu-render-test >/dev/null 2>&1; then
    docker build -q --platform linux/amd64 -t mgu-render-test "$MGU_RENDER_DIR/docker/test" >/dev/null
fi

SNAP="$ROOT/native/player-engine/build/test/mgv_nv12_snap"
if [[ ! -f "$SNAP" ]]; then
    echo "ERROR: Missing decoded NV12 MGVF snapshot ($SNAP). Run bash tools/build_engine.sh --test first." >&2
    exit 1
fi

echo "== [3/4] Replaying ID8 (2880x764 layer) & ID7 (1796x632 layer) through real mgu-render (Mesa llvmpipe)"
docker run --rm --platform linux/amd64 \
    -v "$MGU_RENDER_DIR:/mr:ro" \
    -v "$OUT:/out" \
    -v "$SNAP:/snap.mgv:ro" \
    -w /mr \
    mgu-render-test sh -c '
        set -eu
        cp /snap.mgv /dev/shm/mgu-video-idrive78
        chmod 0644 /dev/shm/mgu-video-idrive78
        for s in id8-browser id8-video-live id8-podcast id7-video-live id8-fullscreen id7-fullscreen; do
            echo "  rendering $s..."
            build/host/mgu-render --replay "/out/${s}.bin" --out "/out/${s}.pam" >"/out/${s}.render.log" 2>&1
            if grep -qiE "ERROR|refus|invalid|mismatch" "/out/${s}.render.log"; then
                echo "WARN/ERR in ${s}.render.log:"
                cat "/out/${s}.render.log"
            fi
        done
        rm -f /dev/shm/mgu-video-idrive78
    '

echo "== [4/4] Verifying rendered PAM dimensions & non-black video pixels -> PNG"
python3 - "$OUT" <<'PY'
import os, struct, sys, zlib

out = sys.argv[1]

def write_png(path, w, h, rgba):
    def chunk(t, d):
        c = t + d
        return struct.pack('>I', len(d)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)
    stride = w * 4
    raw = b''.join(b'\x00' + rgba[y * stride:(y + 1) * stride] for y in range(h))
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))

def read_pam(path):
    raw = open(path, 'rb').read()
    end = raw.index(b'ENDHDR\n') + 7
    hdr = raw[:end].decode('ascii')
    w = h = depth = 0
    for line in hdr.splitlines():
        p = line.split()
        if len(p) == 2 and p[0] == 'WIDTH': w = int(p[1])
        elif len(p) == 2 and p[0] == 'HEIGHT': h = int(p[1])
        elif len(p) == 2 and p[0] == 'DEPTH': depth = int(p[1])
    px = raw[end:]
    assert depth == 4 and len(px) == w * h * 4, f"bad pam {path}: {w}x{h} d={depth} len={len(px)}"
    return w, h, px

expected = {
    'id8-browser': (2880, 764),
    'id8-video-live': (2880, 764),
    'id8-podcast': (2880, 764),
    'id7-video-live': (1796, 632),
    'id8-fullscreen': (2880, 960),
    'id7-fullscreen': (1920, 720),
}

for name, (ew, eh) in expected.items():
    pam = os.path.join(out, name + '.pam')
    w, h, px = read_pam(pam)
    assert (w, h) == (ew, eh), f"{name}: got {w}x{h}, expected {ew}x{eh}"
    # Sample center region for non-black pixels
    cx0, cx1 = w // 4, (3 * w) // 4
    cy0, cy1 = h // 5, (3 * h) // 5
    non_black = 0
    total = 0
    for y in range(cy0, cy1, 4):
        row = y * w * 4
        for x in range(cx0, cx1, 4):
            i = row + x * 4
            total += 1
            if px[i] > 16 or px[i+1] > 16 or px[i+2] > 16:
                non_black += 1
    pct = 100.0 * non_black / max(1, total)
    png_path = os.path.join(out, name + '.png')
    write_png(png_path, w, h, px)
    assert pct > 10.0, f"{name}: center viewport looks blank ({pct:.1f}% non-black)"
    print(f"  PASS  {name}: {w}x{h}, {pct:.1f}% non-black center pixels -> {png_path}")

print("== ALL ID8 & ID7 EMULATOR RENDER TESTS PASSED ==")
PY
