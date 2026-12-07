# iDrive 7 & 8 Universal Video Player („MGU VLC”)

Player video universal pentru unitățile BMW **iDrive 7 (`MGU18`)** și **iDrive 8 (`MGU21`, `hwgen=21`)**, proiectat să redea fișiere video de pe **stick USB**, **upload Wi-Fi de pe telefon** și **stream-uri de rețea (HTTP/HLS/Tvheadend/YouTube)**, cu decodare hardware Intel MSDK/VAAPI, fallback software, subtitrări (`SRT`/`ASS`/`VTT`/`PGS`/`DVBSUB`) și audio nativ în difuzoarele mașinii.

## Documentație

- **[PRD.md](PRD.md)** — Product Requirements Document complet (cerințe funcționale, nefuncționale, siguranță VIM/Podcast Mode, compatibilitate ID7 vs ID8 `MGU21`/`MGU22`, foaie de parcurs în 4 faze).
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — Contract IPC, layout MGVF (`NV12`/`I420`), pipeline audio SmartX/AudioManager și diferențe ID7 vs ID8.
- **[AGENTS.md](AGENTS.md)** — Reguli stricte de dezvoltare, ABI (`glibc 2.27`), Node 8 și politici de securitate.

## Structura Repo-ului

```text
idrive78-video-player/
├── PRD.md                      # Specificația completă de produs și roadmap
├── AGENTS.md                   # Reguli de codare, build și securitate MGU
├── mgu-repo.json               # Manifest Store (schema 1) pentru ID7 și ID8
├── docs/
│   └── ARCHITECTURE.md         # Protocol IPC, MGVF, AudioManager, ID7/ID8
├── apps/
│   └── idrive78_player/        # Aplicația OAP (Node 8.16.2 + mgu-render/1)
│       ├── mgu-app.json
│       ├── release.json
│       ├── src/
│       └── assets/
├── native/
│   ├── idrive78-player-d/      # Daemon systemd + USB scanner + companion HTTP
│   │   ├── component.json
│   │   └── systemd/
│   └── player-engine/          # Motor C++ static (FFmpeg + MSDK/VAAPI + libass + ALSA)
│       └── src/
├── tools/                      # Scripturi de build Docker (ubuntu:18.04) & verificare ABI
└── test/                       # Teste automate (Docker glibc 2.27 + fake ALSA + mgu-render)
```

## Status curent

Repo inițializat cu **PRD v1.0.0**, arhitectură și schelet Store pentru implementarea **Fazei 1 (MVP USB Local ID7 + ID8)**.
