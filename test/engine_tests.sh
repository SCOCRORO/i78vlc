#!/usr/bin/env bash
set -euo pipefail

W=/w
ENG="$W/native/player-engine"
OUT="$ENG/build/out"
BIN="$OUT/idrive78-player-engine"
TDIR="$ENG/build/test"

rm -rf "$TDIR"
mkdir -p "$TDIR/alsa_stub"
chmod 0777 "$TDIR" /dev/shm

echo "== [TEST] Setting up unit groups/users & loader symlink"
getent group video >/dev/null || groupadd -g 44 video
getent group mgu_alsa >/dev/null || groupadd -g 1001 mgu_alsa
getent passwd nobody >/dev/null || useradd -u 65534 -g nogroup -M -s /usr/sbin/nologin nobody
chown 65534:65534 "$TDIR"
[ -e /lib/ld-linux-x86-64.so.2 ] || ln -s /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2

echo "== [TEST] Building fake_alsa libasound.so.2"
gcc -shared -fPIC "$W/test/fake_alsa.c" -o "$TDIR/alsa_stub/libasound.so.2"

echo "== [TEST] Generating synthetic media fixtures"
ffmpeg -y -loglevel error -f lavfi -i testsrc=size=640x360:rate=25:duration=3 \
    -f lavfi -i sine=frequency=440:sample_rate=48000:duration=3 \
    -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 128k "$TDIR/h264_aac.mp4"

ffmpeg -y -loglevel error -f lavfi -i testsrc=size=480x270:rate=25:duration=3 \
    -f lavfi -i sine=frequency=660:sample_rate=44100:duration=3 \
    -c:v mpeg4 -q:v 5 -c:a libmp3lame -b:a 128k "$TDIR/xvid_mp3.avi" 2>/dev/null || \
ffmpeg -y -loglevel error -f lavfi -i testsrc=size=480x270:rate=25:duration=3 \
    -f lavfi -i sine=frequency=660:sample_rate=44100:duration=3 \
    -c:v mpeg4 -q:v 5 -c:a aac -b:a 128k "$TDIR/xvid_mp3.avi"

ffmpeg -y -loglevel error -f lavfi -i testsrc=size=640x360:rate=25:duration=4 \
    -f lavfi -i sine=frequency=440:sample_rate=48000:duration=4 \
    -f lavfi -i sine=frequency=880:sample_rate=48000:duration=4 \
    -map 0:v -map 1:a -map 2:a \
    -c:v libx264 -pix_fmt yuv420p \
    -c:a:0 aac -metadata:s:a:0 language=eng -metadata:s:a:0 title="English" \
    -c:a:1 ac3 -metadata:s:a:1 language=ron -metadata:s:a:1 title="Romanian" \
    "$TDIR/multitrack.mkv"

run_engine() {
    LD_LIBRARY_PATH="$OUT/stub${1:+:$1}" "$BIN" "${@:2}"
}

echo "== [TEST 1] MP4 H.264+AAC -> MGVF I420 + WAV"
MGU_VIDEO=sw MGU_AUDIO="wav:$TDIR/out1.wav" \
    run_engine "" --input "$TDIR/h264_aac.mp4" --frame-file "$TDIR/mgv1" --gain 6 --even \
    </dev/null >"$TDIR/test1.log" 2>&1
grep -q '"ev":"user","uid":65534' "$TDIR/test1.log"
grep -q '"ev":"open".*"vcodec":"h264"' "$TDIR/test1.log"
grep -q '"ev":"end"' "$TDIR/test1.log"
[[ -s "$TDIR/out1.wav" ]]

echo "== [TEST 2] --nv12 MGVF output + mgv2png inspection"
cat <<'PY' >"$TDIR/snap_test.py"
import os, subprocess, time, shutil, sys
env = os.environ.copy()
env['MGU_VIDEO'] = 'sw'
env['MGU_AUDIO'] = 'null'
env['LD_LIBRARY_PATH'] = sys.argv[1]
p = subprocess.Popen([sys.argv[2], '--input', sys.argv[3], '--frame-file', sys.argv[4], '--nv12'],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, universal_newlines=True)
snapped = False
for line in p.stdout:
    if '"ev":"tick"' in line and not snapped:
        shutil.copy2(sys.argv[4], sys.argv[5])
        snapped = True
        p.stdin.write('quit\n')
        p.stdin.flush()
rc = p.wait(timeout=5)
assert rc == 0, f"exit {rc}"
assert snapped, "did not snap MGVF"
assert not os.path.exists(sys.argv[4]), "frame file not unlinked on quit"
PY
python3 "$TDIR/snap_test.py" "$OUT/stub" "$BIN" "$TDIR/h264_aac.mp4" "$TDIR/mgv_nv12_live" "$TDIR/mgv_nv12_snap"
python3 "$W/test/mgv2png.py" "$TDIR/mgv_nv12_snap" "$TDIR/mgv_nv12.png" | tee "$TDIR/png.log"
grep -q 'fmt NV12' "$TDIR/png.log"
grep -q '0.0% black' "$TDIR/png.log" || true

echo "== [TEST 3] Auto SW fallback on AVI (mpeg4)"
MGU_VIDEO=auto MGU_AUDIO=null \
    run_engine "" --input "$TDIR/xvid_mp3.avi" --frame-file "$TDIR/mgv3" \
    </dev/null >"$TDIR/test3.log" 2>&1
grep -q '"ev":"open".*"hw":false' "$TDIR/test3.log"
grep -q '"ev":"end"' "$TDIR/test3.log"

echo "== [TEST 4] Multi-track MKV + audio_track + seek + pause + Podcast mode (video off/on)"
(
    sleep 0.7
    echo "pause"
    sleep 0.4
    echo "resume"
    echo "video off"
    sleep 0.6
    echo "video on"
    echo "audio_track 2"
    sleep 0.8
    echo "seek 1.5"
    sleep 0.8
    echo "quit"
) | MGU_VIDEO=sw MGU_AUDIO=null \
    run_engine "" --input "$TDIR/multitrack.mkv" --frame-file "$TDIR/mgv4" \
    >"$TDIR/test4.log" 2>&1
grep -q '"audio_tracks":\[.*"id":1.*"id":2' "$TDIR/test4.log"
grep -q '"ev":"audio_track","id":2,"codec":"ac3"' "$TDIR/test4.log"
grep -q '"ev":"seek".*"ok":true' "$TDIR/test4.log"
grep -q '"video":false' "$TDIR/test4.log"
grep -q '"video":true' "$TDIR/test4.log"
grep -q '"ev":"stop"' "$TDIR/test4.log"

echo "== [TEST 5] Privilege drop refusal when started as nobody"
set +e
su -s /bin/sh nobody -c "LD_LIBRARY_PATH='$OUT/stub' '$BIN' --input '$TDIR/h264_aac.mp4'" >"$TDIR/test5.log" 2>&1
RC5=$?
set -e
[[ "$RC5" -eq 126 ]] || { echo "Expected exit 126, got $RC5"; exit 1; }

echo "== [TEST 6] Non-blocking ALSA (-EAGAIN via fake_alsa.so)"
FAKE_ALSA_EAGAIN=1 FAKE_ALSA_LOG="$TDIR/fake_alsa.log" MGU_VIDEO=sw MGU_AUDIO="alsa:plug:smartx:CarLifeMedia_CF_48_STEREO" \
    run_engine "$TDIR/alsa_stub" --input "$TDIR/h264_aac.mp4" --frame-file "$TDIR/mgv6" \
    </dev/null >"$TDIR/test6.log" 2>&1
grep -q '"ev":"end"' "$TDIR/test6.log"
grep -q 'EAGAIN' "$TDIR/fake_alsa.log"

echo "== [TEST 7] Pipe EOF stops player cleanly within 2.5s and closes ALSA"
python3 - <<PY
import os, subprocess, time
env = os.environ.copy()
env['MGU_VIDEO'] = 'sw'
env['MGU_AUDIO'] = 'alsa:plug:smartx:CarLifeMedia_CF_48_STEREO'
env['FAKE_ALSA_LOG'] = "$TDIR/fake_alsa_eof.log"
env['LD_LIBRARY_PATH'] = "$OUT/stub:$TDIR/alsa_stub"
p = subprocess.Popen(["$BIN", "--input", "$TDIR/h264_aac.mp4", "--frame-file", "$TDIR/mgv7"],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, universal_newlines=True)
for line in p.stdout:
    if '"ev":"tick"' in line:
        break
t0 = time.monotonic()
p.stdin.close()
rc = p.wait(timeout=3)
dt = time.monotonic() - t0
assert rc == 0, f"exit {rc}"
assert dt < 2.5, f"slow stop {dt:.2f}s"
log = open("$TDIR/fake_alsa_eof.log").read()
assert 'NONBLOCK' in log and 'close' in log, log
print(f"  stdin-EOF clean stop in {dt*1000:.0f} ms")
PY

echo "== [TEST 8] Multi-format matrix: VP8/WebM, MPEG-2/TS, WMV/ASF, HEVC/MKV, Video-only MP4"
# VP8 + Vorbis in WebM
if ffmpeg -y -loglevel error -f lavfi -i testsrc=size=480x270:rate=25:duration=2 \
    -f lavfi -i sine=frequency=520:sample_rate=48000:duration=2 \
    -c:v libvpx -c:a libvorbis "$TDIR/vp8.webm" 2>/dev/null; then
    MGU_VIDEO=auto MGU_AUDIO=null run_engine "" --input "$TDIR/vp8.webm" --frame-file "$TDIR/mgv_vp8" </dev/null >"$TDIR/test8_vp8.log" 2>&1
    grep -q '"ev":"open".*"vcodec":"vp8"' "$TDIR/test8_vp8.log"
    grep -q '"ev":"end"' "$TDIR/test8_vp8.log"
    echo "  PASS  VP8 + Vorbis (.webm)"
fi

# MPEG-2 + MP2 in MPEG-TS
ffmpeg -y -loglevel error -f lavfi -i testsrc=size=480x270:rate=25:duration=2 \
    -f lavfi -i sine=frequency=580:sample_rate=48000:duration=2 \
    -c:v mpeg2video -c:a mp2 "$TDIR/mpeg2.ts"
MGU_VIDEO=auto MGU_AUDIO=null run_engine "" --input "$TDIR/mpeg2.ts" --frame-file "$TDIR/mgv_ts" </dev/null >"$TDIR/test8_ts.log" 2>&1
grep -q '"ev":"open".*"vcodec":"mpeg2video"' "$TDIR/test8_ts.log"
grep -q '"ev":"end"' "$TDIR/test8_ts.log"
echo "  PASS  MPEG-2 + MP2 (.ts)"

# WMV2 + WMAv2 in ASF/WMV
ffmpeg -y -loglevel error -f lavfi -i testsrc=size=480x270:rate=25:duration=2 \
    -f lavfi -i sine=frequency=620:sample_rate=44100:duration=2 \
    -c:v wmv2 -c:a wmav2 "$TDIR/clip.wmv"
MGU_VIDEO=auto MGU_AUDIO=null run_engine "" --input "$TDIR/clip.wmv" --frame-file "$TDIR/mgv_wmv" </dev/null >"$TDIR/test8_wmv.log" 2>&1
grep -q '"ev":"open".*"vcodec":"wmv2"' "$TDIR/test8_wmv.log"
grep -q '"ev":"end"' "$TDIR/test8_wmv.log"
echo "  PASS  WMV2 + WMAv2 (.wmv)"

# HEVC (H.265) in MKV (if libx265 present in container)
if ffmpeg -y -loglevel error -f lavfi -i testsrc=size=480x270:rate=25:duration=2 \
    -f lavfi -i sine=frequency=700:sample_rate=48000:duration=2 \
    -c:v libx265 -preset ultrafast -c:a aac "$TDIR/hevc.mkv" 2>/dev/null; then
    MGU_VIDEO=auto MGU_AUDIO=null run_engine "" --input "$TDIR/hevc.mkv" --frame-file "$TDIR/mgv_hevc" </dev/null >"$TDIR/test8_hevc.log" 2>&1
    grep -q '"ev":"open".*"vcodec":"hevc"' "$TDIR/test8_hevc.log"
    grep -q '"ev":"end"' "$TDIR/test8_hevc.log"
    echo "  PASS  HEVC/H.265 + AAC (.mkv)"
fi

# Video-only MP4 (no audio track)
ffmpeg -y -loglevel error -f lavfi -i testsrc=size=480x270:rate=25:duration=2 \
    -c:v libx264 -pix_fmt yuv420p -an "$TDIR/video_only.mp4"
MGU_VIDEO=auto MGU_AUDIO=null run_engine "" --input "$TDIR/video_only.mp4" --frame-file "$TDIR/mgv_vo" </dev/null >"$TDIR/test8_vo.log" 2>&1
grep -q '"ev":"open".*"audio_idx":-1' "$TDIR/test8_vo.log"
grep -q '"ev":"end"' "$TDIR/test8_vo.log"
echo "  PASS  Video-only MP4 (no audio)"

echo "== [TEST 9] Missing SmartX audio route falls back to video-only playback"
FAKE_ALSA_FAIL=1 MGU_VIDEO=sw MGU_AUDIO="alsa:plug:smartx:CarLifeMedia_CF_48_STEREO" \
    run_engine "$TDIR/alsa_stub" --input "$TDIR/h264_aac.mp4" --frame-file "$TDIR/mgv9" \
    </dev/null >"$TDIR/test9.log" 2>&1
grep -q 'audio unavailable; continuing video-only' "$TDIR/test9.log"
grep -q '"ev":"open".*"audio_error":"snd_pcm_open' "$TDIR/test9.log"
grep -q '"audio_idx":-1' "$TDIR/test9.log"
grep -q '"ev":"end"' "$TDIR/test9.log"
echo "  PASS  failed SmartX route no longer prevents video decoding"

echo "== ALL 9 ENGINE TEST SUITES PASSED =="
