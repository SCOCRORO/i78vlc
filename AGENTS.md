# AGENTS.md — Reguli de dezvoltare `idrive78-video-player`

1. **Zero fișiere proprietare BMW SDK:** Nu comite niciodată fișiere din `oap-sdk`, binare firmware sau `javascript/app.js` pre-linkat. Aplicația OAP se leagă împotriva donorului unității la build/deploy.
2. **Compatibilitate ABI nativă (`ubuntu:18.04`, `x86-64`):**
   - Orice binar C/C++ pentru MGU (`MGU21` — iDrive 7 & iDrive 8 `x86-64`) trebuie compilat cu `-Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2`, `-static-libstdc++ -static-libgcc`, și simboluri `<= GLIBC_2.27`.
   - `libasound.so.2` se încarcă exclusiv prin `dlopen` la runtime.
   - Procesul de decodare/audio trebuie să arunce ireversibil privilegiile la `nobody` (`65534`) + `video` + `mgu_alsa` (`PR_SET_NO_NEW_PRIVS`) înainte de a deschide orice fișier sau URL.
   - Verifică `uname -m == x86_64` în scriptul `check` (exclude explicit `MGU22` `aarch64`).
3. **Compatibilitate Node 8 (`apps/idrive78_player`):**
   - Codul OAP rulează pe **Node `8.16.2`** (`8.9.4` pe unități 2019). Fără optional chaining (`?.`), nullish coalescing (`??`) sau API-uri ES2020+.
   - `"mguLocalOnly": true` obligatoriu pe pachetul aplicației.
   - Nu declara `DynamicMediaPlayer` în manifestul Store pe ID7.
4. **Ergonomie `FrontCCU` (iDrive 7):**
   - Pe ID7, `NORTH` și `WEST` sunt consumate de HMI; fiecare ecran și control OSD trebuie să fie complet navigabil folosind `TURN_CW`, `TURN_CCW`, `PRESS`, `BACK`, `EAST`, `SOUTH`.
5. **Siguranță USB & VIM:**
   - Stick-urile USB (`/media/*`) se montează și citesc exclusiv **read-only** (`O_NOFOLLOW`, fără `remount,rw`).
   - Video rulează mereu, parcat sau în mers: fără VIM și fără citirea vitezei (`Vehicle2` nu se declară; decizia proprietarului, 2026-12-08). Nu reintroduce oprirea video la viteză fără cererea explicită a proprietarului. Redarea se oprește doar când aplicația iese de pe ecran.
