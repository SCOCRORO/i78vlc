// SPDX-License-Identifier: GPL-3.0-or-later
/* audio_out.cpp - SmartX CarLife ALSA / WAV / null output with Car DSP (gain, compressor, limiter).
 * ALSA handling follows rnz-youtube/yt_audio.cpp & uxplay-mgu/mgu_audio.cpp.
 * Car DSP (gain 0..15 dB, -30 dBFS 2.5:1 compressor, -1 dBFS peak limiter) follows aurelmarius/tvh-player.
 * Note: pow, exp, log10 use double precision so glibc symbols remain <= GLIBC_2.25.
 */
#include "audio_out.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <dlfcn.h>
#include <errno.h>
#include <mutex>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <string>
#include <thread>
#include <chrono>
#include <vector>

extern "C" {
#include <libavutil/channel_layout.h>
#include <libswresample/swresample.h>
}

namespace i78 {

typedef struct snd_pcm snd_pcm_t;
struct Alsa {
    int (*open)(snd_pcm_t **, const char *, int, int);
    int (*set_params)(snd_pcm_t *, int, int, unsigned, unsigned, int, unsigned);
    long (*writei)(snd_pcm_t *, const void *, unsigned long);
    int (*recover)(snd_pcm_t *, int, int);
    int (*delay)(snd_pcm_t *, long *);
    int (*close)(snd_pcm_t *);
    const char *(*strerror)(int);
};

struct AudioOut::Impl {
    std::mutex m;
    AVCodecContext *ctx = nullptr;
    AVFrame *fr = nullptr;
    SwrContext *swr = nullptr;
    std::vector<float> flt;
    std::vector<int16_t> s16;

    enum Kind { NUL, WAV, ALSA } kind = NUL;
    std::string target, err;
    snd_pcm_t *pcm = nullptr;
    Alsa A{};
    bool alsa_loaded = false;
    FILE *wav = nullptr;
    uint32_t wav_bytes = 0;

    std::atomic<int> gain_cdb{0};
    std::atomic<bool> even{false};
    std::atomic<int> volume_milli{1000};
    float dsp_env = 0.0f, dsp_lim = 0.0f;

    unsigned long long samples = 0, packets = 0, late = 0, full = 0, limited = 0, errors = 0, xruns = 0;

    /* Drift: the engine paces audio by the CPU's monotonic clock, SmartX plays it on the audio DSP's clock. Any ppm
     * between them slowly fills or drains the buffer until writes overflow (dropped frames) or underrun (an xrun per
     * packet): both crackle. The fill measured before each write is held at the level it settled to in the first
     * seconds, by stretching the resampler's output by at most 0.2 % (inaudible). */
    double fill_avg = -1.0;      /* EMA of the buffer fill before a write, ms */
    double fill_target = -1.0;   /* the fill to hold, ms; < 0: still measuring */
    double fill_sum = 0.0;
    int fill_n = 0;
    unsigned long long since_comp = 0;
    int comp = 0;                /* the compensation set last, samples per second */
    std::atomic<int> fill_rep{-1}, comp_rep{0}; /* for tick, read from the engine's own thread */
    void reset_drift() {
        if (swr && comp) swr_set_compensation(swr, 0, (int)kRate);
        fill_avg = -1.0; fill_target = -1.0; fill_sum = 0.0; fill_n = 0; since_comp = 0; comp = 0;
        fill_rep.store(-1);
        comp_rep.store(0);
    }
    int state = 0;

    const int kPlayback = 0, kS16LE = 2, kRwInterleaved = 3, kNonblock = 1;
    const unsigned kCh = 2;
    const unsigned kRate = 48000;

    unsigned buffer_us() const {
        const char *e = getenv("MGU_ALSA_US");
        /* 200 ms of room: one AC-3 frame is 32 ms and E-AC-3/DTS ones longer; with 64 ms most of them did not fit
         * next to the lead and were dropped whole (crackle on files with those codecs). */
        return e && atoi(e) > 0 ? (unsigned)atoi(e) : 200000u;
    }
    long drop_above_ms() const { return (long)(buffer_us() / 1000u) + 25; }

    bool alsa_load() {
        if (alsa_loaded) return true;
        void *h = dlopen("libasound.so.2", RTLD_NOW);
        if (!h) { err = std::string("dlopen libasound.so.2: ") + dlerror(); return false; }
#define SYM(f, n) (*(void **)&A.f = dlsym(h, n))
        alsa_loaded = SYM(open, "snd_pcm_open") &&
                      SYM(set_params, "snd_pcm_set_params") &&
                      SYM(writei, "snd_pcm_writei") &&
                      SYM(recover, "snd_pcm_recover") &&
                      SYM(delay, "snd_pcm_delay") &&
                      SYM(close, "snd_pcm_close") &&
                      SYM(strerror, "snd_strerror");
#undef SYM
        if (!alsa_loaded) err = "libasound.so.2 lacks a required symbol";
        return alsa_loaded;
    }

    void wav_header(uint32_t data) {
        const uint32_t rate = kRate, ch = kCh, br = rate * 2 * ch, riff = 36 + data, fmt = 16;
        const uint16_t pcm_fmt = 1, chs = (uint16_t)ch, ba = (uint16_t)(2 * ch), bits = 16;
        fseek(wav, 0, SEEK_SET);
        fwrite("RIFF", 1, 4, wav); fwrite(&riff, 4, 1, wav); fwrite("WAVEfmt ", 1, 8, wav);
        fwrite(&fmt, 4, 1, wav); fwrite(&pcm_fmt, 2, 1, wav); fwrite(&chs, 2, 1, wav); fwrite(&rate, 4, 1, wav);
        fwrite(&br, 4, 1, wav); fwrite(&ba, 2, 1, wav); fwrite(&bits, 2, 1, wav); fwrite("data", 1, 4, wav);
        fwrite(&data, 4, 1, wav);
        fseek(wav, 0, SEEK_END);
    }

    void parse_target() {
        const char *e = getenv("MGU_AUDIO");
        std::string s = e && *e ? e : "alsa:plug:smartx:CarLifeMedia_CF_48_STEREO";
        if (s == "null") { kind = NUL; target = "null"; }
        else if (s.compare(0, 4, "wav:") == 0 && s.size() > 4) { kind = WAV; target = s.substr(4); }
        else if (s.compare(0, 5, "alsa:") == 0 && s.size() > 5) { kind = ALSA; target = s.substr(5); }
        else { kind = NUL; target = "null"; err = "MGU_AUDIO not understood: " + s; }
    }

    bool open_decoder(const AVCodecParameters *par, std::string *e) {
        if (ctx) avcodec_free_context(&ctx);
        if (swr) swr_free(&swr);
        const AVCodec *c = avcodec_find_decoder(par->codec_id);
        if (!c) { *e = std::string("no decoder for ") + avcodec_get_name(par->codec_id); return false; }
        ctx = avcodec_alloc_context3(c);
        if (!ctx || avcodec_parameters_to_context(ctx, par) < 0) {
            *e = "avcodec_alloc_context3/parameters failed";
            return false;
        }
        if (avcodec_open2(ctx, c, nullptr) < 0) {
            *e = "avcodec_open2 failed";
            return false;
        }
        return true;
    }

    void run_dsp_and_pack(int n) {
        const float CEIL = 0.891f; /* -1 dBFS */
        const bool ev = even.load();
        const float g = (float)pow(10.0, (gain_cdb.load() / 100.0 + (ev ? 8.0 : 0.0)) / 20.0) *
                        (volume_milli.load() / 1000.0f);
        const float r = (float)kRate;
        const float att = (float)exp(-1.0 / (0.005 * r));
        const float rel = (float)exp(-1.0 / (0.25 * r));
        const float lrel = (float)exp(-1.0 / (0.15 * r));
        const float T = -30.0f;
        const float k = 1.0f - 1.0f / 2.5f;

        s16.resize((size_t)n * 2);
        unsigned long long lim_cnt = 0;
        for (int i = 0; i < n; i++) {
            float L = flt[2 * i];
            float R = flt[2 * i + 1];
            float cg = 1.0f;
            if (ev) {
                const float x = std::max(std::fabs(L), std::fabs(R));
                dsp_env = x > dsp_env ? att * dsp_env + (1.0f - att) * x : rel * dsp_env + (1.0f - rel) * x;
                const float db = 20.0f * (float)log10((double)dsp_env + 1e-9);
                if (db > T) cg = (float)pow(10.0, (double)(-(db - T) * k / 20.0));
            }
            L *= g * cg;
            R *= g * cg;
            const float p = std::max(std::fabs(L), std::fabs(R));
            dsp_lim = p > dsp_lim ? p : lrel * dsp_lim + (1.0f - lrel) * p;
            if (dsp_lim > CEIL) {
                const float lg = CEIL / dsp_lim;
                L *= lg;
                R *= lg;
                lim_cnt++;
            }
            const long sl = lrint(L * 32767.0);
            const long sr = lrint(R * 32767.0);
            s16[2 * i] = (int16_t)(sl < -32768 ? -32768 : sl > 32767 ? 32767 : sl);
            s16[2 * i + 1] = (int16_t)(sr < -32768 ? -32768 : sr > 32767 ? 32767 : sr);
        }
        limited += lim_cnt;
    }

    /* Before a frame goes through the resampler: measure the fill and keep it at its target. */
    void track_drift() {
        if (kind != ALSA || !pcm || !swr) return;
        long d = 0;
        if (A.delay(pcm, &d) != 0 || d <= 0) {
            /* Empty or in xrun (a pause, a seek, the start): measure again from here. */
            if (fill_target >= 0.0 || fill_n) reset_drift();
            return;
        }
        const double ms = d * 1000.0 / (double)kRate;
        fill_avg = fill_avg < 0.0 ? ms : fill_avg * 0.95 + ms * 0.05;
        fill_rep.store((int)lrint(fill_avg));
        if (fill_target < 0.0) {
            /* the first ~100 frames (2-3 s) settle the level the pacing gives; never aim below 40 ms */
            fill_sum += ms;
            if (++fill_n >= 100) fill_target = std::max(40.0, fill_sum / fill_n);
            return;
        }
        if (since_comp < kRate) return; /* once a second */
        since_comp = 0;
        const double err = fill_avg - fill_target; /* > 0: too much queued, play slightly fewer samples */
        int want = (int)lrint(-err * 2.0);         /* samples per second; 50 ms off -> the 96 cap */
        if (want > 96) want = 96;
        if (want < -96) want = -96;
        if (std::fabs(err) < 3.0) want = 0;
        if (want != comp && swr_set_compensation(swr, want, (int)kRate) >= 0) {
            comp = want;
            comp_rep.store(want);
        }
    }

    void write_pcm(const int16_t *data, int n) {
        if (n <= 0) return;
        samples += (unsigned long long)n;
        since_comp += (unsigned long long)n;
        if (kind == WAV && wav) {
            fwrite(data, 2 * kCh, (size_t)n, wav);
            wav_bytes += (uint32_t)(2 * kCh * n);
            return;
        }
        if (kind != ALSA || !pcm) return;
        long d = 0;
        if (A.delay(pcm, &d) == 0 && d * 1000.0 / (double)kRate > drop_above_ms()) {
            late++;
            return;
        }
        /* Non-blocking PCM: a full buffer waits for room (the device drains it in real time) instead of dropping
         * the frame, and a short write sends the rest. Bounded, so a stuck device cannot hang the engine. */
        const int16_t *p = data;
        long left = n;
        int waited_ms = 0, recovers = 0;
        while (left > 0) {
            const long w = A.writei(pcm, p, (unsigned long)left);
            if (w > 0) {
                p += w * kCh;
                left -= w;
                continue;
            }
            if (w == -EAGAIN || w == 0) {
                if (waited_ms >= 400) { full++; break; }
                std::this_thread::sleep_for(std::chrono::milliseconds(2));
                waited_ms += 2;
                continue;
            }
            errors++;
            if (w == -EPIPE) xruns++;
            reset_drift();
            if (++recovers > 3 || A.recover(pcm, (int)w, 1) < 0) break;
        }
    }

    void close_all() {
        if (pcm) { A.close(pcm); pcm = nullptr; }
        if (wav) { wav_header(wav_bytes); fclose(wav); wav = nullptr; }
        if (ctx) avcodec_free_context(&ctx);
        if (fr) av_frame_free(&fr);
        if (swr) swr_free(&swr);
        state = 0;
    }
};

AudioOut::~AudioOut() {
    if (!p_) return;
    close();
    delete p_;
}

bool AudioOut::start(const AVCodecParameters *par, double gain_db, bool even, double volume, std::string *err) {
    p_ = new Impl;
    std::lock_guard<std::mutex> l(p_->m);
    p_->parse_target();
    set_gain_db(gain_db);
    p_->even.store(even);
    set_volume(volume);

    if (!p_->open_decoder(par, err)) {
        p_->state = -1;
        return false;
    }
    p_->fr = av_frame_alloc();
    if (!p_->fr) {
        *err = "av_frame_alloc failed";
        p_->state = -1;
        return false;
    }

    if (p_->kind == Impl::WAV) {
        p_->wav = fopen(p_->target.c_str(), "wb");
        if (!p_->wav) {
            *err = "cannot create " + p_->target;
            p_->state = -1;
            return false;
        }
        p_->wav_header(0);
        p_->wav_bytes = 0;
    } else if (p_->kind == Impl::ALSA) {
        int rc = p_->alsa_load() ? p_->A.open(&p_->pcm, p_->target.c_str(), p_->kPlayback, p_->kNonblock) : -1;
        if (rc < 0) {
            *err = rc != -1 ? (std::string("snd_pcm_open ") + p_->target + ": " + p_->A.strerror(rc)) : p_->err;
            p_->pcm = nullptr;
            p_->state = -1;
            return false;
        }
        rc = p_->A.set_params(p_->pcm, p_->kS16LE, p_->kRwInterleaved, p_->kCh, p_->kRate, 1, p_->buffer_us());
        if (rc < 0 && p_->buffer_us() != 64000u) {
            /* the device may refuse a larger buffer: the size that worked before */
            rc = p_->A.set_params(p_->pcm, p_->kS16LE, p_->kRwInterleaved, p_->kCh, p_->kRate, 1, 64000u);
        }
        if (rc < 0) {
            *err = std::string("snd_pcm_set_params: ") + p_->A.strerror(rc);
            p_->A.close(p_->pcm);
            p_->pcm = nullptr;
            p_->state = -1;
            return false;
        }
    }
    p_->state = 1;
    return true;
}

bool AudioOut::switch_stream(const AVCodecParameters *par, std::string *err) {
    if (!p_) return false;
    std::lock_guard<std::mutex> l(p_->m);
    p_->dsp_env = 0.0f;
    p_->dsp_lim = 0.0f;
    /* the new track may have another rate or layout: the resampler is built again from its first frame */
    p_->reset_drift();
    if (p_->swr) swr_free(&p_->swr);
    return p_->open_decoder(par, err);
}

bool AudioOut::feed(const AVPacket *pkt, std::string *err) {
    if (!p_) return true;
    std::lock_guard<std::mutex> l(p_->m);
    if (!p_->ctx) return true;
    p_->packets++;
    int rc = avcodec_send_packet(p_->ctx, pkt);
    if (rc < 0) {
        p_->errors++;
        return true;
    }
    while ((rc = avcodec_receive_frame(p_->ctx, p_->fr)) == 0) {
        if (!p_->swr) {
            AVChannelLayout in = p_->fr->ch_layout;
            if (in.nb_channels <= 0) av_channel_layout_default(&in, 2);
            AVChannelLayout out;
            av_channel_layout_default(&out, 2);
            if (swr_alloc_set_opts2(&p_->swr, &out, AV_SAMPLE_FMT_FLT, (int)p_->kRate,
                                    &in, (AVSampleFormat)p_->fr->format, p_->fr->sample_rate, 0, nullptr) < 0 ||
                swr_init(p_->swr) < 0) {
                *err = "swr_init failed";
                p_->errors++;
                av_frame_unref(p_->fr);
                return false;
            }
        }
        p_->track_drift();
        const int cap = swr_get_out_samples(p_->swr, p_->fr->nb_samples) + 256;
        p_->flt.resize((size_t)cap * 2);
        uint8_t *o[1] = {(uint8_t *)p_->flt.data()};
        const int n = swr_convert(p_->swr, o, cap, (const uint8_t **)p_->fr->extended_data, p_->fr->nb_samples);
        if (n > 0) {
            p_->run_dsp_and_pack(n);
            p_->write_pcm(p_->s16.data(), n);
        }
        av_frame_unref(p_->fr);
    }
    return true;
}

void AudioOut::flush() {
    if (!p_) return;
    std::lock_guard<std::mutex> l(p_->m);
    if (p_->ctx) avcodec_flush_buffers(p_->ctx);
    if (p_->swr) swr_convert(p_->swr, nullptr, 0, nullptr, 0);
    p_->reset_drift();
}

void AudioOut::close() {
    if (!p_) return;
    std::lock_guard<std::mutex> l(p_->m);
    p_->close_all();
}

void AudioOut::set_gain_db(double db) {
    if (!p_) return;
    const double c = db < 0.0 ? 0.0 : db > 15.0 ? 15.0 : db;
    p_->gain_cdb.store((int)lrint(c * 100.0));
}

void AudioOut::set_even(bool on) {
    if (p_) p_->even.store(on);
}

void AudioOut::set_volume(double v) {
    if (!p_) return;
    const double c = v < 0.0 ? 0.0 : v > 1.0 ? 1.0 : v;
    p_->volume_milli.store((int)lrint(c * 1000.0));
}

double AudioOut::gain_db() const { return p_ ? p_->gain_cdb.load() / 100.0 : 0.0; }
bool AudioOut::even() const { return p_ ? p_->even.load() : false; }
unsigned long long AudioOut::samples() const { return p_ ? p_->samples : 0; }
unsigned long long AudioOut::packets() const { return p_ ? p_->packets : 0; }
unsigned long long AudioOut::late_drops() const { return p_ ? p_->late : 0; }
unsigned long long AudioOut::full_drops() const { return p_ ? p_->full : 0; }
unsigned long long AudioOut::limited_samples() const { return p_ ? p_->limited : 0; }
unsigned long long AudioOut::errors() const { return p_ ? p_->errors : 0; }
unsigned long long AudioOut::xruns() const { return p_ ? p_->xruns : 0; }
int AudioOut::fill_ms() const { return p_ ? p_->fill_rep.load() : -1; }
int AudioOut::compensation() const { return p_ ? p_->comp_rep.load() : 0; }
int AudioOut::open_state() const { return p_ ? p_->state : 0; }
const std::string &AudioOut::device() const {
    static const std::string empty;
    return p_ ? p_->target : empty;
}

}  // namespace i78
