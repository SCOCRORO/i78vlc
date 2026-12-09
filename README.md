# i78vlc — iDrive 7 & 8 Universal Video Player („MGU VLC”)

Player video universal pentru unitățile BMW **MGU21** (**iDrive 8** cu `oap-mainapp21` și **iDrive 7** cu `oap-mainapp`, `x86-64`, `hwgen=21`), conceput pentru redare de pe **stick USB** cu suport extins de containere/codecuri, **Video in Motion (`VIM: ON`)**, decodare hardware **Intel MSDK** cu fallback automat software (**FFmpeg 6.1.2**) și ieșire audio nativă pe difuzoarele mașinii (**SmartX CarLife + AudioManager `287 -> 1024`**).

> **Compatibilitate MGU21 (iDrive 7 & iDrive 8) vs MGU22:**
> - **Suportat (`MGU21`, `x86-64`):** atât **iDrive 7** (`oap-mainapp`), cât și **iDrive 8** (`oap-mainapp21`, cu MGU Store / SCOC Store și `/dev/dri/renderD128`).
> - **Nesuportat (`MGU22`, `aarch64`):** unitățile ulterioare Qualcomm Snapdragon SA8155 (`SP21 / G70`, rulează HMI8 nativ fără `oap-mainapp21` / MGU Store).

---

## Formate suportate

- **Containere USB scanate automat (`usb_scanner.js`):**
  `.mp4`, `.m4v`, `.mov`, `.mkv`, `.webm`, `.avi`, `.ts`, `.m2ts`, `.mts`, `.mpg`, `.mpeg`, `.vob`, `.flv`, `.3gp`, `.ogv`, `.ogm`, `.wmv`, `.asf`, `.divx`, `.rm`, `.rmvb`, `.dv`, `.mxf`
- **Subtitrări externe detectate automat lângă fișier:** `.srt`, `.ass`, `.ssa`, `.vtt`
- **Codecuri video (`player-engine`):** `H.264/AVC`, `H.265/HEVC`, `VP8`, `VP9`, `MPEG-4 Part 2 / Xvid / DivX`, `MSMPEG4 v1/v2/v3`, `WMV1/WMV2/WMV3`, `VC-1`, `MPEG-1`, `MPEG-2`, `Theora`, `FLV1`, `H.263`, `MJPEG`, `ProRes`, `DNxHD`
- **Codecuri audio:** `AAC` (`aac_latm`), `AC-3`, `E-AC-3`, `DTS (dca)`, `MP3`, `MP2`, `FLAC`, `Opus`, `Vorbis`, `ALAC`, `WMAv1`, `WMAv2`, `WMAPro`, `PCM` (`s16le/s24le/s32le/f32le/u8`), `ADPCM`
- **Funcții player:**
  - **VIM (`VIM: ON` implicit):** toggle direct din ecranul principal; cu `VIM: OFF`, la peste `3 km/h` (sau viteză expirată `>5s`) comută automat în **Podcast Mode** (audio-only cu bară de progres și informații piesă).
  - **Multi-track audio MKV/TS**, control seek `±15s` / `±60s`, **Car DSP** (boost `gain` + compresor/limiter `EVEN`).

---

## Structura Repo-ului

```text
i78vlc/
├── PRD.md                           # Cerințe produs, compatibilitate ID7/ID8 și roadmap
├── AGENTS.md                        # Reguli ABI (glibc 2.27), Node 8.16.2 și securitate MGU
├── mgu-repo.json                    # Manifest MGU/SCOC Store (schema 1)
├── docs/
│   └── ARCHITECTURE.md              # Protocol JSON Lines IPC, MGVF (NV12/I420), SmartX/AudioManager
├── apps/
│   └── idrive78_player/             # Aplicația OAP (Node 8.16.2 + mgu-render/1)
│       ├── mgu-app.json
│       ├── release.json
│       ├── src/                     # main.js, ui.js, safety.js, car_audio.js, canvas.js etc.
│       └── package/                 # RHMI Data ID7 & ID8, manifest.json, permissions.json, fonts/
├── native/
│   ├── idrive78-player-d/           # Daemon systemd (usb_scanner.js, daemon.js, component.json)
│   └── player-engine/               # Motor C++ static FFmpeg 6.1.2 + Intel MSDK + ALSA SmartX
├── tools/
│   ├── build_engine.sh              # Build + test C++ în Docker ubuntu:18.04
│   ├── build_engine_inner.sh        # Script build FFmpeg/MSDK + verificare ABI (woc_abi.py)
│   └── pack_usb.py                  # Împachetare catalog USB/Store (schema 2)
└── test/
    ├── engine_tests.sh              # 8 suite de teste C++ (containere, seek, ALSA -EAGAIN, EOF, drop root)
    ├── e2e_id8_id7_test.js          # Teste unitare Node 8.16.2 + generare replay mgu-render ID8/ID7
    ├── run_emulator_tests.sh        # Runner complet Node 8.16.2 + randare reală mgu-render (Mesa llvmpipe)
    ├── fake_alsa.c                  # Stub libasound.so.2 pentru simulare -EAGAIN și închidere curată
    └── mgv2png.py                   # Inspector MGVF -> PNG pentru frame-uri NV12/I420
```

---

## Cerințe pe mașina de build & test

- **Docker** (cu suport `linux/amd64` pentru imaginile `ubuntu:18.04`, `node:8.16.2-stretch` și `mgu-render-test`)
- **Python 3** (pentru `tools/pack_usb.py` și conversia `PAM -> PNG` din `test/run_emulator_tests.sh`)
- **`mgu-render`** din `scoc-store/native/mgu-render` (implicit `/home/rnz/Projects/scoc-store/native/mgu-render`, suprascris cu `MGU_RENDER_DIR=/cale/catre/mgu-render` pentru testele de randare UI)

---

## Build și Teste Automate (pe PC)

### 1. Compilare motor nativ C++ + Teste Codec, ABI și IPC (`ubuntu:18.04`)

Compilează FFmpeg `n6.1.2` + `idrive78-player-engine`, verifică compatibilitatea strictă cu unitatea (`PT_INTERP: /lib/ld-linux-x86-64.so.2`, maxim `GLIBC_2.27`, 20 simboluri verificate cu `woc_abi.py`) și rulează **toate cele 8 suite** din [`test/engine_tests.sh`](test/engine_tests.sh):

```bash
bash tools/build_engine.sh --test
```

Ce verifică automat cele 8 teste:
1. Decodare **MP4 (`H.264 + AAC`)** -> MGVF `I420` + WAV cu drop privilege `uid=65534 (nobody)` + DSP `--gain 6 --even`.
2. Output **`--nv12` MGVF** + conversie `mgv2png.py` și ștergerea frame-file la `quit`.
3. Fallback automat `MGU_VIDEO=auto` -> software pe **AVI (`mpeg4 + mp3/aac`)**.
4. **MKV multi-track**: comutare `audio_track 2` (`AC-3`), `pause`/`resume`, `video off`/`on` (Podcast Mode) și `seek`.
5. Refuz de rulare dacă binarul nu este pornit cu drept de drop privilege (`nobody` -> `exit 126`).
6. Comportament non-blocking ALSA (`-EAGAIN` simulat via `fake_alsa.c`).
7. Oprire curată la `stdin EOF` în `< 2.5s` cu închiderea corectă a device-ului ALSA.
8. Matrice extinsă multi-format: **VP8 + Vorbis (`.webm`)**, **MPEG-2 + MP2 (`.ts`)**, **WMV2 + WMAv2 (`.wmv`)**, **HEVC/H.265 + AAC (`.mkv`)** și **MP4 doar video (`audio_idx: -1`)**.

*(Dacă vrei doar compilarea fără suitele de test, rulează `bash tools/build_engine.sh`.)*

### 2. Împachetare catalog USB / Store

Generează pachetele deterministe `.tgz` și `catalog.json` (schema 2) în `dist/usb-repo/mgu-repo/idrive78-video-player/`:

```bash
python3 tools/pack_usb.py
```

### 3. Teste Emulator (`Node 8.16.2` + randare reală `mgu-render` ID8 & ID7)

Rulează testele unitare în `node:8.16.2-stretch` (exact versiunea Node de pe MGU) și redă sesiunile generate prin `mgu-render` cu `Mesa llvmpipe` la rezoluțiile reale ale mașinii:

```bash
bash test/run_emulator_tests.sh
```

*(Dacă `scoc-store/native/mgu-render` este în altă cale: `MGU_RENDER_DIR=/cale/ta/mgu-render bash test/run_emulator_tests.sh`)*

Ce verifică:
- **`usb_scanner`:** parsare `/proc/mounts` exFAT, extensii video, sortare naturală, asociere `.srt`.
- **`safety`:** `VIM: ON` păstrează video la `80 km/h`; `VIM: OFF` intră în Podcast Mode peste `3 km/h`; invalidare date viteză vechi (`> 5s`); ascundere completă la ieșire din foreground.
- **`oap_link` module check:** validează toate cele 10 module din `apps/idrive78_player/src/` pentru bundling compatibil MGU Store (`./*.js`, fără dependențe Node >8).
- **`car_audio`:** achiziție și eliberare AudioManager (`287 -> 1024`) prin Promise-uri SOME/IP compatibile `oap-sdk`.
- **Imagini randate real (`test/out/*.png`):**
  - `id8-browser.png` (`2880x764`) — browser fișiere USB + toggle `VIM: ON/OFF`
  - `id8-video-live.png` (`2880x764`) — player video live cu overlay OSD și cadru MGVF NV12
  - `id8-podcast.png` (`2880x764`) — mod Podcast (VIM OFF în mers)
  - `id7-video-live.png` (`1796x632`) — fallback ecran iDrive 7

### 4. Verificare suplimentară pachete finale + IPC `daemon.js` pe Node 8.16.2

```bash
docker run --rm \
  -v "$PWD:/work:ro" \
  node:8.16.2-stretch bash -lc '
set -euo pipefail
mkdir -p /tmp/tool_pkg /tmp/app_pkg /tmp/fake_usb
tar -xzf /work/dist/usb-repo/mgu-repo/idrive78-video-player/packages/idrive78-player-d@0.1.0.tgz -C /tmp/tool_pkg
tar -xzf /work/dist/usb-repo/mgu-repo/idrive78-video-player/packages/idrive78_player@0.1.0.tgz -C /tmp/app_pkg
for f in /tmp/tool_pkg/files/*.js /tmp/app_pkg/src/*.js; do node --check "$f"; done
echo "node --check OK"
'
```

---

## Testare pe Mașină (iDrive 8 & iDrive 7 — MGU21)

### Opțiunea A: Instalare directă din MGU Store (`scocroro/i78vlc`)

Repository-ul folosește layout-ul **Catalog Release** (`catalog` + release-urile `<id>@<version>` publicate cu `python3 tools/publish_github.py`), deoarece binarul C++ nativ `idrive78-player-engine` nu se compilează pe mașină.

1. În MGU Store (pe mașină sau din pagina Phone Access), adaugă sursa GitHub **`scocroro/i78vlc`** (canal **Releases / Catalog**).
2. Repo-ul `SCOCRORO/i78vlc` este **public**: sursa nu cere autentificare. **Nu** adăuga repo-ul ca sursă *Branch / Repository*: binarul nativ al motorului nu este în git (doar în release-uri), așa că instalarea din branch nu poate livra `idrive78-player-d`.
3. Instalează **`idrive78_player`** din Store *(trage automat dependența `idrive78-player-d`)*.
4. **Pe iDrive 8 (`oap-mainapp21`):** dacă aplicația nou instalată nu apare imediat în Apps (din cauza mecanismului `nextStart`), dă un **reboot unității** (ține apăsat butonul de volum ~30s).
5. Pune fișierele video de test pe un stick USB (FAT32/exFAT) și deschide aplicația.

### Opțiunea B: Pregătire stick USB (fără internet în mașină)

1. Rulează build-ul + packer-ul:
   ```bash
   bash tools/build_engine.sh --test
   python3 tools/pack_usb.py
   ```
2. Formatează un stick USB în **FAT32** sau **exFAT**.
3. Copiază folderul `dist/usb-repo/mgu-repo` pe rădăcina stick-ului, astfel încât structura să fie:
   ```text
   <USB>/
   ├── mgu-repo/
   │   └── idrive78-video-player/
   │       ├── catalog.json
   │       └── packages/
   │           ├── idrive78-player-d@0.1.0.tgz
   │           └── idrive78_player@0.1.0.tgz
   └── Filme/
       ├── test_h264.mp4
       ├── test_hevc.mkv
       ├── test_hevc.srt
       └── test_wmv.wmv
   ```
4. Conectează stick-ul în mașină, deschide **MGU Store / SCOC Store** și instalează **`idrive78_player`** din sursa USB *(trage automat dependența `idrive78-player-d`)*.
5. **Pe iDrive 8 (`oap-mainapp21`):** dacă aplicația nou instalată nu apare imediat în Apps (din cauza mecanismului `nextStart`), dă un **reboot unității** (ține apăsat butonul de volum ~30s).

### Checklist de testare în mașină

- [ ] **Scanare USB:** Aplicația pornește și listează fișierele video din `<USB>/Filme/`, sortate natural, ignorând `mgu-repo/`.
- [ ] **Decodare & Imagine (`2880x764` pe ID8):** Video-ul se afișează centrat; verifică `H.264 (.mp4)`, `HEVC (.mkv)`, `VP8/VP9 (.webm)`, `AVI`, `TS`, `WMV`.
- [ ] **Audio în difuzoare (critică pe ID8):** Sunetul intră automat pe sistemul audio al mașinii (SmartX `CarLifeMedia_CF_48_STEREO` + AudioManager `287 -> 1024`) și revine la radio/media la ieșirea din aplicație.
- [ ] **Controale OSD & iDrive Controller:** Play/Pause, Seek `±15s` / `±60s`, Next/Prev, schimbare pistă audio (pe `.mkv` multi-track), `Gain` / `EVEN` DSP, subtitrare `.srt`.
- [ ] **Video in Motion (`VIM`):**
  - Cu `VIM: ON` -> la viteză `> 5 km/h` imaginea rămâne activă.
  - Comutând pe `VIM: OFF` -> în mers (`> 3 km/h`) intră automat în **Podcast Mode**, iar la oprire revine imaginea.

### Depanare rapidă pe unitate (SSH)

```bash
# Status și loguri daemon nativ + motor FFmpeg/MSDK/ALSA
systemctl status idrive78-player-d
journalctl -u idrive78-player-d -n 100 --no-pager

# Verificare node DRI pentru MSDK Intel HW decode
ls -l /dev/dri/renderD128

# Verificare socket IPC și frame buffer MGVF
ls -l /run/idrive78-player/ctl.sock /dev/shm/mgu-video-idrive78
```
