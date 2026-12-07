# Arhitectura Tehnică — `idrive78-video-player`

Acest document detaliază contractele tehnice între aplicația OAP (`apps/idrive78_player`), daemon-ul systemd (`native/idrive78-player-d`) și motorul nativ C++ (`native/player-engine`).

---

## 1. Contractul IPC: Aplicație OAP ↔ Daemon (`ctl.sock`)

- **Socket:** `/run/idrive78-player/ctl.sock` (`mode 0660`, proprietar `root:<app_gid>` determinat dinamic din `/var/opt/public/oap/oap_12201/data/apps/idrive78_player.json` sau echivalentul ID8 `oap-mainapp21`).
- **Framing:** JSON Lines (`\n`-delimited) bidirecțional.

### Comenzi (`app -> daemon`)
| Comandă JSON | Descriere |
|---|---|
| `{"op":"scan_usb"}` | Scanează mount-urile din `/proc/mounts` (`/media/*`, `/run/media/*`, `/mnt/usb*`) read-only și returnează arborele de fișiere media + subtitrările asociate. |
| `{"op":"probe","path":"..."}` | Extrage metadate (durată, stream-uri video/audio/subtitrări, rezoluție) prin worker-ul `probe`. |
| `{"op":"play","source":"...","start":0,"nv12":true,"max_w":1920,"max_h":1080,"audio_track":0,"sub_track":-1,"gain_db":9,"even":true}` | Pornește `idrive78-player-engine` (ca `nobody` + `video` + `mgu_alsa`) cu fișierul `/dev/shm/mgu-video-idrive78`. |
| `{"op":"pause"}` / `{"op":"resume"}` | Pune pauză / reia ceasul A/V fără a distruge sesiunea. |
| `{"op":"seek","sec":123.5}` | Salt la poziția exactă (forward prin pipe `stdin` către engine). |
| `{"op":"video","on":false}` | Activează/dezactivează decodarea și scrierea MGVF (folosit pentru **Podcast / Audio-Only Mode** în mers fără a întrerupe sunetul!). |
| `{"op":"audio_track","idx":1}` / `{"op":"audio_delay","ms":-150}` | Comută pista audio sau decalajul A/V live. |
| `{"op":"sub","track":0,"delay_ms":0,"size":"medium"}` | Activează/schimbă subtitrarea internă/externă (`track: -1` = off). |
| `{"op":"aspect","mode":"fit|fill|16_9|4_3"}` | Schimbă modul de încadrare VPP / `OP_VIDEO`. |
| `{"op":"companion","on":true}` | Pornește/oprește serverul HTTP local + regula `nft` pe `wlan_bridge`. |
| `{"op":"stop"}` | Trimite `quit` + `SIGTERM` cu timeout 2.5 s; engine-ul închide ALSA primul și șterge `/dev/shm/mgu-video-idrive78`. |

### Evenimente (`daemon -> app`)
- `{"ev":"usb_changed","mounts":[...]}`
- `{"ev":"open","duration":5420.1,"w":1920,"h":1080,"hw":true,"vcodec":"h264","audio_tracks":[...],"sub_tracks":[...]}`
- `{"ev":"tick","pos":124.5,"paused":false,"video_on":true,"late":0,"adrop":0,"buf_s":8.2}` (la fiecare `500 ms`)
- `{"ev":"end"}` / `{"ev":"error","code":"...","msg":"..."}`

---

## 2. Pipeline Video & Memorie Partajată (`MGVF v1`)

1. **Structura `MgvfHead` (64 octeți) în `/dev/shm/mgu-video-idrive78`:**
   - `magic = 0x4656474d` (`"MGVF"`), `version = 1`
   - `w, h` (numere pare, `16..2048`, `w * h * 3 <= 12 MiB`)
   - `seq, slot, nslot` (`nslot = 3`)
   - `matrix` (`0` = BT.601, `1` = BT.709), `full` (`0` = limited, `1` = full)
   - `format` (`0` = I420, `1` = NV12 când `mgu-render` raportează `CAP_VIDEO_NV12 = 256`)
2. **Ordinea atomică de scriere:**
   - Scrie planurile în slot `(slot + 1) % nslot` (plus compunerea subtitrării peste frame) -> `atomic_store_release(slot, next_slot)` -> `atomic_store_release(seq, seq + 1)`.
3. **Control `mgu-render/1` din UI:**
   - `MI_VIDEO` (`13`) cu `id = 1`, `path = "/dev/shm/mgu-video-idrive78"`.
   - `OP_VIDEO` (`19`) desenat în lista de ops (cu rect calculat pentru `Fit`/`Fill`/`16:9`/`4:3`).
   - La `M_PLACE` resize, clientul re-trimite `MI_VIDEO`.
   - La ieșire/Podcast mode: `MI_DROP_VIDEO` (`14`).

---

## 3. Pipeline Audio & Arbitraj SOME/IP

1. **SOME/IP (în `apps/idrive78_player/src/car_audio.js`):**
   - `org.genivi.am.commandinterface.CommandControl` (`45088`, v1.1, instanța `1`)
   - `org.genivi.am.routinginterface.RoutingControlObserver` (`45090`, v1.0, instanța `1`)
   - **Pași:** `getListMainConnections` -> cooperare lock `/tmp/idrive78-287/` (compatibil cu `/tmp/aurelm-287/`) -> `hookSourceAvailablityStatusChange(287, A_AVAILABLE)` -> `connect(287, 1024)` -> așteptare `CS_CONNECTED` (`2`).
   - La oprire: `disconnect(mainConnectionID)` -> `287` înapoi `A_UNAVAILABLE`.
2. **ALSA SmartX (în `native/player-engine`):**
   - `drop_root()` -> `nobody` (`65534`), grupuri `video` (`44`) și `mgu_alsa` (`917`), `PR_SET_NO_NEW_PRIVS`.
   - `dlopen("libasound.so.2")` -> `plug:smartx:CarLifeMedia_CF_48_STEREO`, `SND_PCM_NONBLOCK`, `S16_LE`, `48000 Hz`, `2 ch`, buffer `64000 µs`.
   - DSP opțional în lanț: `libswresample` (downmix + resample 48 kHz float) -> `Compressor (-30 dBFS, 2.5:1)` -> `Gain (0..+15 dB)` -> `Peak Limiter (-1 dBFS)` -> `S16_LE`.

---

## 4. Diferențe Runtime iDrive 7 vs. iDrive 8 (ambele pe `MGU21`)

| Aspect | iDrive 7 (`MGU21`, `oap-mainapp`) | iDrive 8 (`MGU21`, `oap-mainapp21`, `hwgen=21`) |
|---|---|---|
| Detectare unitate | `!/usr/lib/oap-mainapp21` | `/usr/lib/oap-mainapp21` prezent + `uname -m == x86_64` |
| Renderer placement | `embed` (`1796x632`) sau `layer` (`1790x638`) | Exclusiv `layer` (`0,76,2880,764`) |
| Controller `FrontCCU` | `NORTH` & `WEST` blocate de HMI -> navigare prin `TURN_CW`/`TURN_CCW`/`PRESS`/`BACK`/`EAST`/`SOUTH` | Toate direcțiile disponibile + touch-first |
| `oapAppSettings` | `FOREGROUND`, `cpuLimit: 60`, `memoryThresholdKB: 196608`, `ParentState` în `ID7` | `uiDescriptions/ID8/`, `appletId [20000..29999]`, `package/` `.tgz` |
| Install / Update | Activare imediată (cu bounce controlat `oap-mainapp`) | `nextStart` (la boot următor) sau live hook; fără rollback |
