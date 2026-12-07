# PRD: iDrive 7 & 8 Universal Video Player („MGU VLC”)

- **Proiect:** `idrive78-video-player` (`idrive78_player` + `idrive78-player-d`)
- **Versiune PRD:** `1.0.0`
- **Data:** `2026-12-07`
- **Status:** Draft aprobat pentru implementare Faza 1
- **Platforme țintă:** BMW **MGU21** (**iDrive 7** `oap-mainapp` și **iDrive 8** `oap-mainapp21`, `x86-64`, `hwgen=21`)
- **Distribuție:** MGU Store / SCOC Store (fără SSH manual pe mașină)

---

## 1. Context și Problemă

Utilizatorii BMW iDrive 7 și iDrive 8 cu unitate MGU nu au un player media universal („de tip VLC”) capabil să redea fluent fișiere video de pe **stick USB**, din **stocarea telefonului/locală** sau din **stream-uri de rețea**, cu **subtitrări**, **piste audio multiple** și **sunet nativ în difuzoarele mașinii**.

Analiza codului existent în ecosistem arată că piesele tehnice sunt deja dovedite separat, dar niciun proiect existent nu le reunește într-un produs complet:

| Proiect / Sursă analizată | Ce oferă | Ce îi lipsește |
|---|---|---|
| `NamelsMissing/mgu-apps` (`mgu_video_hub`, `video-net`) | Scanare USB (`/media/*`), upload Wi-Fi de pe telefon (`:18879` + `nft`), extensii `.mp4/.mkv/.mov/.avi/.webm` | Nu are decodare hardware (folosește `ffmpeg` CLI extern prin pipe Node 8 -> max 15 fps CPU), fără seek real, fără fullscreen, fără subtitrări, fără rutare AudioManager, netestat pe mașină |
| `JustAnotherPU/ridetube` (`jap_ridetube`, `ytdec`) | Decodare hardware MSDK/VAAPI (`H.264` + `VP9`) -> MGVF, UX complet (fullscreen, OSD auto-hide, double-tap seek, touchpad, butoane volan, speller) | Fără USB/fișiere locale, elimină intenționat subtitrările (`no_captions()`), folosește `MediaPlayer` `1046` (YouTube), necesită `jap-node22` (49 MB), doar ID7 |
| `pinguinooo/idrive7-apps` (`ridetube_plus`) | Check combinat `speed === 0` + cutie `P` (`VehicleInformation`), UI Watch + chips | Netestat pe mașină, bypass VIM activ implicit, conflict ID cu upstream RideTube |
| `Oussemf/idrive-apps` (`oussem_youtube`) | Rebrand YouTube al RideTube `0.7.1` | Hardcodează `noVideo = () => false` (bypass VIM permanent), conflict socket cu `jap-ridetube-d` |
| `bmwmgu/rnz-cast` (`rnz-youtube`, `rnz-audio`, `rnz_cast_test`) | Motor C++ static FFmpeg `n6.1.2` + MSDK/VAAPI + ALSA SmartX (`nobody` + `mgu_alsa`), rută AudioManager `287 -> 1024` **testată pe mașină**, ceas A/V unic, 64 teste Docker | Doar H.264 + AAC, fără subtitrări, fără USB browser |
| `aurelmarius/bmw-apps` (`tvh-player`, `myairplay`) | Gain `0..15 dB` + Peak Limiter `-1 dBFS` + Compressor `-30 dBFS` 2.5:1 (`even`), subtitrări `dvbsub` randate peste I420, arbitraj cooperativ `287` (`/tmp/*-287/`) | Doar MPEG-TS pe `stdin` fără seek, doar ID7 |
| `IterioDev/car-apps` (`oap-driverecorder-next`, `turnview`, `overlays`, `screencast`) | Compatibilitate reală **ID7 + ID8**, `oapAppSettings` (`cpuLimit: 60`, `memoryThresholdKB: 196608`), `ParentState` ID7, management cote `/var/opt` (`setquota`) | Aplicații de cameră/overlay/screencast, nu player media general |
| `scoc-store` & `robertnisipeanu/mgu-store` (`mgu-render`, `mgu-deploy`, `app-privacy`) | `mgu-render` cu **`CAP_VIDEO_NV12 = 256`**, `layer` (ID7+ID8) & `embed` (ID7), `mguLocalOnly`, `appletId` ID8 `[20000..29999]`, USB repo polling | Infrastructură de Store/Renderer, nu player media |
| `idriveemulator/IDEmu` (`mgu7`, `mgu22`) | Confirmă `udisks2`/`usbDaemon` (`/media/<label>`) și diferența critică **MGU21 (x86-64) vs. MGU22 (Qualcomm ARM64)** | Emulator firmware |

---

## 2. Obiective și Metrici de Succes

### 2.1 Obiective Principale
1. **Plug & Play pe USB Stick (ID7 + ID8 `MGU21`):** Utilizatorul introduce un stick USB (FAT32/exFAT/NTFS/ext4), deschide aplicația și redă filme/seriale/clipuri până la **1080p @ 30–60 fps** cu sunet în difuzoare și subtitrări.
2. **Decodare Hardware + Fallback Universal:** Redare fluentă prin Intel MSDK/VAAPI pentru H.264/HEVC/VP9/MPEG-2 și fallback software automat pentru Xvid/MPEG-4/Hi10P/AV1.
3. **Ergonomie Nativă BMW (Rotary + Touch + Volan):** Navigabil 100% cu controller-ul iDrive (respectând regula `FrontCCU` pe ID7 unde `NORTH`/`WEST` sunt consumate de HMI), touch direct, touchpad consolă și butoane volan.
4. **Zero-SSH & Crash-Safe:** Instalare și actualizare exclusiv prin MGU Store / SCOC Store (`mguLocalOnly: true`), fără fișiere BMW SDK în repo, cu izolare de proces pentru decodare și protecție `recmgr`.

### 2.2 Metrici de Succes (KPI)
- **Fluiditate (HW decode 1080p/720p):** `< 1%` cadre pierdute (`late_drops`), cost GPU/render `< 5 ms/frame` (față de `4.34 ms` măsurat pe `1280x720@32fps` în `rnz_cast_test`).
- **Timp pornire redare fișier USB:** `< 1.5 s` de la click până la primul cadru afișat și sunet conectat.
- **Timp seek:** `< 500 ms` pe USB local pentru MP4/MKV cu index.
- **Oprire curată (Safety / Back / Home):** `< 250 ms` pentru eliberare video (`DROP_VIDEO`) și deconectare rută AudioManager; `< 2.5 s` pentru terminare completă binar nativ.
- **Amprentă memorie MGVF:** Strict `<= 12 MiB` per aplicație (`w * h * 3`, `nslot = 3`).

---

## 3. Matricea de Compatibilitate Hardware & Scope

| Platformă | Arhitectură | OS / libc | Rezoluție UI | Mod Renderer | Status în PRD |
|---|---|---|---|---|---|
| **iDrive 7 (`MGU21`, `oap-mainapp`)** | `x86-64` (Intel Apollo Lake) | Linux `4.14.x`, `glibc 2.27`, `/lib/ld-linux-x86-64.so.2`, Node `8.16.2` | `1920x720` (`embed` `1796x632` / `layer` `1790x638`) | `embed` + `layer` (`mgu-render/1`) | **In-Scope (Prioritar)** |
| **iDrive 8 (`MGU21`, `oap-mainapp21`, `hwgen=21`)** | `x86-64` (Intel Apollo Lake) | Linux `x86-64`, `glibc 2.27`, Node `8.16.2`, `oap-mainapp21` | `2880x960` (`app_area` `0,76,2880,764`) | Exclusiv `layer` (`mgu-render/1`) | **In-Scope (Prioritar)** |
| **iDrive 8 / 8.5 Late (`MGU22`, SP21 / G70)** | `aarch64` (Qualcomm SA8155) | Linux `5.15.x`, `Hmi8`, PulseAudio + Cinemo | `2880x960` | Port separat necesar | **Out-of-Scope Faza 1–3** (blocat curat la `check` pe `uname -m != x86_64`; port `aarch64` în Faza 5 viitoare) |

---

## 4. Utilizatori și Cazuri de Utilizare

1. **Pasionatul cu filme/desene pe stick USB:** Conectează un stick exFAT/NTFS în portul USB al mașinii, navighează folderele cu rotița iDrive sau touch, alege filmul `.mkv`, selectează pista audio (ex. dublat RO vs EN) și subtitrarea `.srt` cu diacritice, setează `Fill/Zoom` pentru ecranul lat BMW.
2. **Șoferul în staționare / încărcare EV:** Începe un film în parcare, apoi pleacă de pe loc — player-ul comută automat în **Mod Podcast / Audio-Only** (oprește decodarea/afișarea video, păstrează sunetul continuu în difuzoare) și reia imaginea automat la următoarea oprire.
3. **Transfer rapid de pe telefon (fără stick):** Scanează un cod QR din aplicație pe hotspot-ul mașinii, încarcă un clip `.mp4` de pe telefon în stocarea internă sau trimite un link YouTube / stream HTTP / Tvheadend (`videoserver`).

---

## 5. Cerințe Funcționale (FR)

### FR-01: Browser USB & Stocare Locală
- Scanare automată read-only a stick-urilor montate în `/proc/mounts` sub `/media/*` (cu fallback `/run/media/*`, `/mnt/usb*`).
- **Interdicție strictă:** Nu se face `remount,rw` pe stick-ul USB; deschidere doar cu `O_NOFOLLOW`, `lstat`, deduplicare `(st_dev, st_ino)` și ignorare foldere sistem (`$RECYCLE.BIN`, `System Volume Information`, `.Trashes`, `mgu-repo`).
- Formate video suportate: `.mp4`, `.m4v`, `.mov`, `.mkv`, `.webm`, `.avi`, `.ts`, `.m2ts`, `.mts`, `.mpg`, `.mpeg`, `.flv`, `.3gp`, `.ogv`.
- Playlist-uri suportate: `.m3u`, `.m3u8`.
- Sortare naturală (ex: `E01`, `E02`, ..., `E10`) și generare asincronă de metadate + thumbnail JPEG în cache LRU (`<= 100 MB`).

### FR-02: Motor Video Universal (HW First + SW Fallback)
- Demuxer `libavformat` static (`FFmpeg n6.1.2+`): MP4/MOV, Matroska/WebM, AVI, MPEG-TS, MPEG-PS, FLV, HLS, Ogg.
- Decodare hardware prioritară prin Intel MSDK/VAAPI (`/dev/dri/renderD128`):
  - **H.264** (`AV_CODEC_ID_H264`, 8-bit, B-frames `DecodedOrder=0`).
  - **VP9** (`AV_CODEC_ID_VP9`, 8-bit, via `libmfx_vp9d_hw64.so` dacă există pe unitate).
  - **HEVC / H.265** (cu verificare plugin HEVC la startup; fallback SW dacă lipsește).
  - **MPEG-2 / VC-1** (MSDK).
- **Fallback software automat** (`libavcodec`, `thread_count = 2` pe Apollo Lake, downscale automat la `<= 1280x720` dacă sursa e `>= 1080p`) pentru: H.264 10-bit (Hi10P), MPEG-4 Part 2 (Xvid/DivX), AV1 sau erori HW.
- **Downscale 4K -> 1080p:** Orice fișier `> 2048px` sau `w*h*3 > 12 MiB` (ex. 4K `3840x2160`) este scalat automat în MSDK VPP la max `1920x1080` (respectiv `1280x720` la 60 fps) înainte de scrierea în MGVF.
- **Deinterlacing:** Activare `MFX_EXTBUFF_VPP_DEINTERLACING` când `PicStruct` indică stream interlaced.

### FR-03: Output Video MGVF (`NV12` Zero-Convert & `I420`)
- Scriere în `/dev/shm/mgu-video-idrive78` (`0600`, `nobody:nogroup`, `nslot = 3`).
- Negociere cu `mgu-render/1` via `X_READY` `caps`:
  - Dacă `CAP_VIDEO_NV12` (`256`) este prezent -> scrie `format = 1` (`MGU_VIDEO_NV12`) direct din VPP fără conversie CPU `nv12_to_i420()`.
  - Altfel -> scrie `format = 0` (`MGU_VIDEO_I420`).
- Propagare corectă `matrix` (`0` BT.601 / `1` BT.709) și `full` (`0` limited / `1` full) în header-ul `MgvfHead` (64 bytes).
- Keepalive către `mgu-render` la fiecare `800 ms` cât ecranul este activ (prevenire timeout de 3 s).

### FR-04: Aspect Ratio & Moduri Ecran
- Comutare live din OSD între: **Fit** (aspect nativ), **Fill / Crop** (umplere ecran ultra-wide 21:9/8:3 fără bare negre sus/jos), **16:9**, **4:3**.
- Pe ID7: suport **Standard (`embed` `1796x632`)** și **Fullscreen Cinema** (cu auto-hide OSD după `4 s`).
- Pe ID8: randare în **`layer` (`2880x764`)** păstrând liberă bara inferioară de climatizare (`y: 840..960`).

### FR-05: Motor Subtitrări Complet
- **Externe:** Auto-detectare lângă fișierul video (`.srt`, `.ass`, `.ssa`, `.vtt`) cu suport complet **UTF-8** și **Windows-1250 / ISO-8859-2** (diacritice românești `ăâîșț`).
- **Interne (embedded):** Text (`subrip`, `ass`, `mov_text`, `webvtt`) și Bitmap (`hdmv_pgs_subtitle`, `dvdsub`, `dvbsub`).
- **Randare:** Compoziție directă în C++ (`libass` static cu font bundled + bitmap alpha-blend) peste frame înainte de commit-ul MGVF.
- **Control OSD:** On/Off, selectare pistă, ajustare dimensiune (`Mic / Mediu / Mare`), ajustare sincronizare (`Sub Delay ±5000 ms` în pași de `100 ms`).

### FR-06: Subsistem Audio „VLC” & Difuzoare Mașină
- **Codecuri audio:** `AAC`, `AC-3`, `E-AC-3`, `DTS (DCA)`, `MP3`, `FLAC`, `Opus`, `Vorbis`, `PCM` -> downmix stereo 48 kHz `S16_LE` prin `libswresample`.
- **Rutare difuzoare:**
  - `idrive78_player` declară în `app.json` doar `org.genivi.am.commandinterface.CommandControl` (`45088`) și `org.genivi.am.routinginterface.RoutingControlObserver` (`45090`) — **fără** `DynamicMediaPlayer` în manifest pe ID7.
  - Conectează sursa `287` (`CarLife`, `A_AVAILABLE`) -> sink `1024` (`MediaSink_Front`), cu arbitraj cooperativ `/tmp/idrive78-287/` + `/tmp/aurelm-287/` și persistare `{ mainConnectionID, bootId }` pentru curățare la crash.
  - `idrive78-player-engine` rulează ca `nobody` + `video` + `mgu_alsa` (`917`) și scrie non-blocking (`64000 µs`) în `plug:smartx:CarLifeMedia_CF_48_STEREO` (aruncând `-EAGAIN` fără blocare).
  - Include **Audio Probe** pentru detecție pe variante ID8 (`MGU21`) dacă ID-ul sursei/sink-ului diferă.
- **Funcții audio:** Selector piste audio (limbă + codec + canale), **Gain `0..+15 dB`**, **Peak Limiter `-1 dBFS`**, **Night/Road Compressor (`even`, `-30 dBFS` 2.5:1)**, și **Audio Delay `±2000 ms`**.

### FR-07: Seek, Resume Playback & Playlist
- Seek precis la secundă (`seek <sec>`), double-tap stânga/dreapta (`±10 s`, cumulativ), drag pe scrubber-ul OSD, taste volan (`statusSearchSwitch1`: tap Next/Prev, hold `±30 s`).
- **Resume DB (`positions.json`):** Salvează poziția ultimelor 100 de fișiere folosind cheia `(filename, file_size)` (independentă de punctul de mount `/media/<label>`), oferind „Reluare de la MM:SS” sau „De la început”.
- **Autoplay Folder:** Trecere automată la următorul fișier video sortat natural din folder (cu countdown 5 s pe ecran).

### FR-08: Control Complet (Rotary `FrontCCU`, Touch, Touchpad, Volan)
- Toate ecranele și OSD-ul sunt navigabile **100% fără `NORTH` și `WEST`** pe iDrive 7 (regula `FrontCCU` din `scoc-store`).
- Suport Touch Divert (`MI_CLAIM` + `EI_TOUCH`/`X_FINGER`) și touchpad consolă (`ZBETouchFrontSide`).

### FR-09: Companion Wi-Fi (Upload Telefon & Telecomandă)
- Serviciu HTTP pornit la cerere pe port dedicat (ex. `18880`) cu token aleatoriu în URL afișat ca **QR Code** pe ecranul mașinii și regulă `nft` pe `wlan_bridge` activă doar cât ecranul Companion e deschis.
- Permite upload fișiere video de pe telefon (streaming pe disc, verificare `statvfs` + cotă `/var/opt` / `/mnt/share` cu rezervă minimă `2048 MB` liberă), trimitere link-uri YouTube/HTTP/M3U și telecomandă Play/Pause/Seek/Volum/Subtitrare.

### FR-10: Streaming Rețea, Tvheadend (`videoserver`) & YouTube
- Suport nativ HTTP/HTTPS/HLS/MPEG-TS (`OpenSSL` cu `cacert.pem` din `mgu-python`).
- Integrare opțională YouTube via `mgu-python` (`3.12.15`) + `yt-dlp` zipapp + `qjs` (QuickJS) cu cache URL-uri per sesiune și acces internet exclusiv prin `mgu-uplink` (`uids.d`).
- Compatibilitate M3U/HTTP cu serverul local `videoserver` (Tvheadend).

### FR-11: Siguranță, Video-in-Motion Policy & Mod „Audio-Only / Podcast”
- Polling la `250 ms` pe `Vehicle2.statusCarSpeed2` (+ `onVisible` / `onFocus`).
- **Implicit (Safe Default):** La viteză `> 3 km/h` (sau semnal invalid `65535` / lipsă `> 5 s`), video-ul se oprește imediat (`DROP_VIDEO = 14`, engine intră în `video off`), iar UI-ul afișează cardul sigur **„Mod Audio în mers”** păstrând sunetul și controalele Play/Pause/Next. La oprire (`<= 3 km/h` timp de 2 s), reia redarea video sincronizat.
- Oprire imediată la `yield_surfaces` (cameră marșarier, apel) și la ieșire (`Back`/`Home`).

### FR-12: Oglindire Opțională Cluster / HUD (Faza 4)
- Strict parcat (`<= 3 km/h`), activată explicit din Setări, buget `<= 2000 KB/s` către `cluster-render`, cu oprire temporară a `waze-on-cluster` pe durata redării și restaurare garantată la oprire (model `rnz_cast_test`).

---

## 6. Cerințe Non-Funcționale (NFR)

1. **NFR-01 ABI & Runtime:** Binarul nativ `idrive78-player-engine` compilat în `ubuntu:18.04`, `PT_INTERP = /lib/ld-linux-x86-64.so.2`, simboluri `<= GLIBC_2.27` (țintă `<= 2.25`), `-static-libstdc++ -static-libgcc`, `FFmpeg` și `libass` linkate static, `libasound.so.2` încărcat prin `dlopen`, verificat automat cu `woc_abi.py`/`ramses_abi.py` contra listelor de export `libmfxhw64`/`libva`.
2. **NFR-02 Privilegii Minime:** Daemon-ul `idrive78-player-d` pornește ca root doar pentru socket `/run/idrive78-player/ctl.sock` (`0660`, grup al aplicației via `sockgroup`), `nft` și lansarea proceselor copil. Motorul player își aruncă ireversibil privilegiile la `nobody` (`65534`) + `video` (`44`) + `mgu_alsa` (`917`) cu `PR_SET_NO_NEW_PRIVS` înainte de a deschide orice fișier sau URL.
3. **NFR-03 Izolare Crash & MainApp:** Unit systemd cu `LimitCORE=1`, înregistrare în `recmgr-restartlist.conf` și `crashNames`. Pachetul OAP marcat `"mguLocalOnly": true` (protecție `app-privacy` `CorruptAppsHandler`).
4. **NFR-04 Zero BMW SDK:** Niciun fișier derivat din `oap-sdk` BMW nu intră în Git; pachetul OAP se leagă de donorul unității la build/deploy.
5. **NFR-05 Node 8 Compatibility:** Tot codul JS din `apps/idrive78_player` rulează pe **Node `8.16.2`** (`8.9.4` compatibil), verificat în Docker `node:8.16.2-stretch` fără sintaxă ES2020+.

---

## 7. Strategia de Testare și Livrare pe Faze

### Verificări Automate (Obligatorii la fiecare PR/Release)
1. **Docker C++ Build & ABI Check (`ubuntu:18.04`):** Verificare `readelf -l`, `objdump -T`, `woc_abi.py`, rulare suită de teste (`MKV H.264+AC3+SRT`, `MP4 HEVC/SW fallback`, `AVI Xvid`, `seek`, `pause`, `gain/compressor`, `subtitles Win-1250`, `drop_root` fail test, `EAGAIN` non-blocking, oprire `< 2.5 s`) cu stub-uri MSDK și `fake_alsa.c` -> verificare PNG generat din MGVF și WAV.
2. **Docker UI & Runtime Check (`node:8.16.2-stretch` + `mgu-render` headless):** Verificare randare scene pe `1796x632` (ID7) și `2880x764` (ID8), navigare `FrontCCU` (fără `NORTH`/`WEST`), tranziție Podcast Mode la viteză `> 3 km/h`, eliberare `287` la `Back`/`Home`/crash.

### Faze de Implementare
- **Faza 1 (MVP USB Local ID7 + ID8):** Motor C++ (FFmpeg + MSDK H.264/VP9/HEVC + SW fallback + MGVF NV12/I420 + ALSA CarLife + gain/limiter) + scanner `/media/*` + UI `idrive78_player` (browser USB, Fullscreen, Seekbar, AudioManager `287 -> 1024`, Podcast mode) -> test pe mașină ID7 & ID8 `MGU21`.
- **Faza 2 (VLC Core Features):** `libass` + PGS/DVD/DVB subtitrări + Win-1250 + selector piste audio/subtitrare + Audio/Sub Delay + Compressor `even` + Resume DB + Thumbnails cache + M3U.
- **Faza 3 (Companion Wi-Fi & Rețea):** Upload telefon HTTP+QR (`nft`), `yt-dlp`+`qjs`+`mgu-python` via `mgu-uplink`, client HTTP/HLS/`videoserver`.
- **Faza 4 (Cluster/HUD & Release Store):** Oglindire Cluster parcat + Audio Probe ID8 + semnare catalog ECDSA P-256 pentru Store.
