/* fake libasound.so.2 for the Y2 tests (no sound hardware in Docker): every call is logged with a
 * timestamp, so the log says whether the device was opened NONBLOCKING, what buffer was asked for, whether
 * writes found nobody reading (EAGAIN) and that the device was closed before the process left.
 *
 *   FAKE_ALSA_LOG   the file to append to (else stderr)
 *   FAKE_ALSA_EAGAIN  1: snd_pcm_writei always returns -EAGAIN, as an input nobody consumes
 *   FAKE_ALSA_FAIL    1: snd_pcm_open fails with -ENODEV (missing SmartX route)
 *
 * Built as libasound.so.2 in build/y2/bin/fake and reached with LD_LIBRARY_PATH; the player dlopens it. */
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

struct snd_pcm {
    int dummy;
};

static FILE *lg(void) {
    static FILE *f = NULL;
    static int tried = 0;
    if (!tried) {
        const char *p = getenv("FAKE_ALSA_LOG");
        tried = 1;
        f = p && *p ? fopen(p, "a") : stderr;
        if (!f) f = stderr;   /* a log the test user cannot create must not take the player down */
    }
    return f;
}

static void logf_(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void logf_(const char *fmt, ...) {
    va_list ap;
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    fprintf(lg(), "%.3f ", t.tv_sec + t.tv_nsec / 1e9);
    va_start(ap, fmt);
    vfprintf(lg(), fmt, ap);
    va_end(ap);
    fputc('\n', lg());
    fflush(lg());
}

int snd_pcm_open(struct snd_pcm **pcm, const char *name, int stream, int mode) {
    static struct snd_pcm one;
    logf_("open %s stream %d mode %d%s", name, stream, mode, (mode & 1) ? " (NONBLOCK)" : "");
    if (getenv("FAKE_ALSA_FAIL") && *getenv("FAKE_ALSA_FAIL") == '1') {
        *pcm = NULL;
        logf_("open failed: ENODEV");
        return -ENODEV;
    }
    *pcm = &one;
    return 0;
}

int snd_pcm_set_params(struct snd_pcm *pcm, int format, int access, unsigned channels, unsigned rate,
                       int soft_resample, unsigned latency) {
    (void) pcm; (void) format; (void) access; (void) soft_resample;
    logf_("set_params format %d access %d channels %u rate %u latency %u us", format, access, channels, rate,
          latency);
    return 0;
}

long snd_pcm_writei(struct snd_pcm *pcm, const void *buf, unsigned long frames) {
    static unsigned long long total = 0;
    (void) pcm; (void) buf;
    total += frames;
    if (getenv("FAKE_ALSA_EAGAIN") && *getenv("FAKE_ALSA_EAGAIN") == '1') {
        logf_("writei %lu -> EAGAIN (nobody reads)", frames);
        return -EAGAIN;
    }
    logf_("writei %lu ok (total %llu frames)", frames, total);
    return (long) frames;
}

int snd_pcm_recover(struct snd_pcm *pcm, int err, int silent) {
    (void) pcm;
    logf_("recover %d silent %d", err, silent);
    return 0;
}

int snd_pcm_delay(struct snd_pcm *pcm, long *delay) {
    (void) pcm;
    *delay = 0;
    return 0;
}

int snd_pcm_close(struct snd_pcm *pcm) {
    (void) pcm;
    logf_("close");
    return 0;
}

const char *snd_strerror(int err) {
    static char b[64];
    snprintf(b, sizeof b, "fake alsa error %d", err);
    return b;
}
