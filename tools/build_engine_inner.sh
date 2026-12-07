#!/usr/bin/env bash
set -euo pipefail

W=/w
ENG="$W/native/player-engine"
BUILD="$ENG/build"
FF_SRC="$BUILD/ffmpeg-src"
FF_BLD="$BUILD/ffmpeg-bld"
FF_OUT="$BUILD/ffmpeg"
OUT="$BUILD/out"
FF_REV="b1a4534186ca51b0457579fc05a5739eb2cc45cd"
FF_FLAGS_ID="i78-vlc-p2-formats-v1"

mkdir -p "$BUILD" "$OUT"

echo "== [1/4] Installing build dependencies in ubuntu:18.04"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends \
    build-essential pkg-config libssl-dev zlib1g-dev \
    python3 python3-pyelftools curl ca-certificates git >/dev/null

if [[ "${RUN_TESTS:-0}" == "1" ]]; then
    apt-get install -y -qq --no-install-recommends ffmpeg >/dev/null
fi

echo "== [2/4] Preparing static FFmpeg n6.1.2"
if [[ ! -f "$FF_OUT/lib/libavformat.a" ]] || [[ "$(cat "$FF_OUT/.flags" 2>/dev/null || true)" != "$FF_FLAGS_ID" ]]; then
    if [[ "$(git -C "$FF_SRC" rev-parse HEAD 2>/dev/null || true)" != "$FF_REV" ]]; then
        rm -rf "$FF_SRC"
        git clone -q --depth 1 --branch n6.1.2 https://github.com/FFmpeg/FFmpeg "$FF_SRC"
        [[ "$(git -C "$FF_SRC" rev-parse HEAD)" == "$FF_REV" ]] || {
            echo "ERROR: FFmpeg n6.1.2 HEAD mismatch" >&2
            exit 1
        }
    fi
    rm -rf "$FF_BLD"
    cp -a "$FF_SRC" "$FF_BLD"
    python3 "$W/tools/ffmpeg-tls.py" "$FF_BLD" >/dev/null
    (
        cd "$FF_BLD"
        ./configure --prefix="$FF_OUT" \
            --disable-everything --disable-doc --disable-debug --disable-autodetect --disable-iconv \
            --disable-x86asm --disable-programs --enable-pthreads --enable-network --enable-openssl --enable-zlib \
            --enable-protocol=file,http,https,tls,tcp,crypto,httpproxy \
            --enable-demuxer=mov,matroska,avi,mpegts,mpegps,flv,hls,ogg,asf,rm,dv,mxf,ivf,nut,wav,mp3,flac,aac \
            --enable-decoder=h264,hevc,vp9,vp8,mpeg4,msmpeg4v1,msmpeg4v2,msmpeg4v3,wmv1,wmv2,wmv3,vc1,mpeg2video,mpeg1video,theora,flv,h263,h263i,h263p,mjpeg,prores,dnxhd,aac,aac_latm,ac3,eac3,dca,mp3,mp2,flac,opus,vorbis,alac,wmav1,wmav2,wmapro,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_u8,adpcm_ms,adpcm_ima_wav \
            --enable-parser=h264,hevc,vp9,vp8,vc1,mpeg4video,mpegvideo,mjpeg,aac,aac_latm,ac3,dca,mpegaudio,flac,opus,vorbis \
            --enable-bsf=h264_mp4toannexb \
            --enable-swscale --enable-swresample \
            --enable-static --disable-shared --enable-pic >"$BUILD/ffmpeg-conf.log" 2>&1
        make -j"$(nproc)" >"$BUILD/ffmpeg-make.log" 2>&1
        make install >>"$BUILD/ffmpeg-make.log" 2>&1
    ) || {
        echo "FFmpeg build failed; tail of logs:" >&2
        tail -n 30 "$BUILD/ffmpeg-conf.log" "$BUILD/ffmpeg-make.log" >&2 || true
        exit 1
    }
    echo "$FF_FLAGS_ID" >"$FF_OUT/.flags"
    rm -rf "$FF_BLD"
fi

echo "== [3/4] Building idrive78-player-engine"
make -s -C "$ENG" FFMPEG="$FF_OUT" OUT="$OUT" clean all
BIN="$OUT/idrive78-player-engine"
ls -lh "$BIN"

echo "== [4/4] Verifying ABI & dynamic loader"
INTERP="$(readelf -l "$BIN" | sed -n 's/.*Requesting program interpreter: \(.*\)]/\1/p')"
echo "  PT_INTERP: $INTERP"
[[ "$INTERP" == "/lib/ld-linux-x86-64.so.2" ]] || {
    echo "ERROR: Expected /lib/ld-linux-x86-64.so.2, got $INTERP" >&2
    exit 1
}

NEWEST_GLIBC="$(objdump -T "$BIN" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -n 1 || true)"
echo "  Max GLIBC symbol: ${NEWEST_GLIBC:-none}"
case "$NEWEST_GLIBC" in
    GLIBC_2.2[8-9]*|GLIBC_2.[3-9]*)
        echo "ERROR: Binary requires $NEWEST_GLIBC (> 2.27)" >&2
        exit 1
        ;;
esac

python3 "$ENG/msdk/tools/woc_abi.py" check-imports "$BIN" \
    --prefix MFX va \
    -- "$ENG/msdk/abi/libmfx.symbols" "$ENG/msdk/abi/libva.symbols" "$ENG/msdk/abi/libva-drm.symbols"

if [[ "${RUN_TESTS:-0}" == "1" ]]; then
    bash "$W/test/engine_tests.sh"
fi

if [[ -n "${HOST_UID:-}" && -n "${HOST_GID:-}" ]]; then
    chown -R "$HOST_UID:$HOST_GID" "$BUILD"
fi
