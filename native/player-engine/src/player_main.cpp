// SPDX-License-Identifier: GPL-3.0-or-later
/* player_main.cpp - idrive78-player-engine: local USB & network media engine for BMW iDrive 7 & 8.
 *
 * Derived from bmwmgu/rnz-cast/native/rnz-youtube/player/yt_player.cpp (GPL-3.0-or-later)
 * and aurelmarius/bmw-apps/native/tvh-player/src/player.cpp (GPL-3.0-or-later).
 *
 * Usage:
 *   idrive78-player-engine --input <FILE_OR_URL> [--audio-input <URL>]
 *                          [--frame-file PATH] [--start S] [--buffer S]
 *                          [--max-w W] [--max-h H] [--nv12]
 *                          [--gain DB] [--even] [--volume V] [--audio-track IDX]
 *
 * stdin commands:
 *   pause | resume | seek <s> | video on | video off | gain <db> | even on | even off
 *   volume <0..1> | audio_delay <ms> | audio_track <idx> | quit
 *
 * stdout JSON lines:
 *   MGU {json}  (user, open, tick, rebuffer, reconnect, seek, audio_track, end, error, stop)
 *
 * Env:
 *   MGU_VIDEO=auto|msdk|sw|off   (default auto: MSDK HW with automatic SW fallback)
 *   MGU_AUDIO=alsa:<dev>|wav:<path>|null
 *   MGU_ALSA_US=64000
 */
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/capability.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavcodec/bsf.h>
#include <libavformat/avformat.h>
#include <libavutil/dict.h>
#include <libavutil/opt.h>
}

#include "audio_out.h"
#include "video_out.h"

namespace {

volatile sig_atomic_t g_sig = 0;
void on_signal(int sig) { (void)sig; g_sig = 1; }

double mono() {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec / 1e9;
}

std::string averr(int e) {
    char b[160];
    av_strerror(e, b, sizeof b);
    return b;
}

std::string json_esc(const std::string &in, size_t max = 200) {
    std::string out;
    for (char c : in) {
        if ((unsigned char)c < 0x20 || c == '"' || c == '\\') continue;
        out += c;
        if (out.size() >= max) break;
    }
    return out;
}

bool is_local_uri(const std::string &u) {
    if (u.empty()) return true;
    if (u.compare(0, 7, "file://") == 0) return true;
    return u.find("://") == std::string::npos;
}

std::mutex g_emit_m;
void emitf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
void emitf(const char *fmt, ...) {
    char buf[4096];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    std::lock_guard<std::mutex> l(g_emit_m);
    printf("MGU %s\n", buf);
    fflush(stdout);
}

struct Config {
    std::string input;
    std::string audio_input;
    std::string frame_file = "/dev/shm/mgu-video-idrive78";
    double start = 0.0;
    double buffer_s = 8.0;
    size_t buffer_mb = 48;
    uint32_t max_w = 1920;
    uint32_t max_h = 1080;
    bool nv12 = false;
    double gain_db = 0.0;
    bool even = false;
    double volume = 1.0;
    int audio_track = -1; /* -1 = best */
};

struct Clock {
    std::mutex m;
    bool started = false, paused = false, held = false;
    double base = 0.0, base_pts = 0.0, frozen = 0.0;
    unsigned seq = 0;

    double now_locked() const { return (paused || held) ? frozen : base_pts + (mono() - base); }
    double now() { std::lock_guard<std::mutex> l(m); return started ? now_locked() : -1.0; }

    void anchor(double pts, unsigned g) {
        std::lock_guard<std::mutex> l(m);
        if (started || g != seq) return;
        started = true;
        base_pts = pts;
        base = mono() + 0.15;
        frozen = pts;
    }
    void reset(unsigned g) {
        std::lock_guard<std::mutex> l(m);
        started = false;
        held = false;
        frozen = 0.0;
        seq = g;
    }
    void set_paused(bool p) { std::lock_guard<std::mutex> l(m); freeze(p, held); paused = p; }
    void set_held(bool h) { std::lock_guard<std::mutex> l(m); freeze(paused, h); held = h; }
    bool is_held() { std::lock_guard<std::mutex> l(m); return held; }
    bool is_paused() { std::lock_guard<std::mutex> l(m); return paused; }

    void freeze(bool p, bool h) {
        const bool was = paused || held, will = p || h;
        if (!started || was == will) return;
        if (will) frozen = base_pts + (mono() - base);
        else { base_pts = frozen; base = mono(); }
    }
};

struct Queue {
    std::mutex m;
    std::condition_variable cv;
    std::deque<AVPacket *> q;
    size_t bytes = 0;
    double last = -1.0;
    bool eof = false;

    void clear() {
        std::lock_guard<std::mutex> l(m);
        for (auto *p : q) av_packet_free(&p);
        q.clear();
        bytes = 0;
        last = -1.0;
        eof = false;
        cv.notify_all();
    }
};

struct Source {
    AVFormatContext *fmt = nullptr;
    int idx = -1;
    AVRational tb{1, 1000};
    double t0 = 0.0, dur = 0.0;
    AVCodecParameters *par = nullptr;
};

struct TrackInfo {
    int stream_idx = -1;
    std::string codec, lang, title;
    int channels = 0, sample_rate = 0;
};

double ts_sec(int64_t v, AVRational tb) {
    return v == AV_NOPTS_VALUE ? -1.0 : v * av_q2d(tb);
}

i78::VideoMode parse_video_mode() {
    const char *e = getenv("MGU_VIDEO");
    if (!e || !*e || strcmp(e, "auto") == 0) return i78::VideoMode::Auto;
    if (strcmp(e, "msdk") == 0) return i78::VideoMode::Msdk;
    if (strcmp(e, "sw") == 0) return i78::VideoMode::Sw;
    if (strcmp(e, "off") == 0) return i78::VideoMode::Off;
    return i78::VideoMode::Auto;
}

class PlayerEngine {
public:
    explicit PlayerEngine(const Config &c) : cfg(c), local(is_local_uri(c.input)) {}
    ~PlayerEngine() { stop(); }

    bool open(std::string *err);
    void start();
    void stop();
    void request_seek(double s);
    void request_audio_track(int stream_idx);
    void set_paused(bool p) { clock.set_paused(p); }
    void set_video_on(bool on) {
        video.set_enabled(on);
        if (!on) video.close_file();
    }
    void set_gain_db(double db) { audio.set_gain_db(db); }
    void set_even(bool on) { audio.set_even(on); }
    void set_volume(double v) { audio.set_volume(v); }
    void set_audio_delay_ms(int ms) {
        if (ms < -2000) ms = -2000;
        if (ms > 2000) ms = 2000;
        audio_delay_ms_.store(ms);
    }

    bool tick();
    bool ended() const { return ended_.load(); }
    bool fatal() const { return fatal_.load(); }
    bool is_local() const { return local; }
    double position();
    double duration() const { return dur_; }
    const std::string &error() const { return error_; }

private:
    Config cfg;
    bool local = true;
    bool split_audio_ = false;

    std::thread vdemux_, ademux_, vdec_, adec_;
    std::atomic<bool> stop_{false}, ended_{false}, fatal_{false};
    bool stopped_ = false;
    std::atomic<int> done_{0};
    std::atomic<int> gen_{0};
    std::atomic<int> audio_delay_ms_{0};

    std::mutex seek_m;
    double seek_target_ = -1.0;
    double seek_from_ = 0.0;
    unsigned seek_seq_ = 0;

    std::mutex eof_m_;
    std::condition_variable eof_cv_;

    std::mutex atrack_m_;
    int pending_atrack_ = -1;

    Clock clock;
    Queue vq, aq;
    Source vs, as;
    std::vector<TrackInfo> audio_tracks_, sub_tracks_;
    i78::VideoOut video;
    i78::AudioOut audio;

    std::string error_;
    double dur_ = 0.0, wait_pos_ = 0.0, warm_ = 0.0;
    double warm_need_ = 0.15;
    double warm_deadline_ = 0.0;
    std::atomic<bool> warm_done_{false};
    int rebuffers_ = 0;
    double last_read_ = 0.0, last_tick_ = 0.0;

    bool seek_pending_locked(unsigned seen) const { return seek_seq_ != seen; }
    bool seek_pending(unsigned seen) { std::lock_guard<std::mutex> l(seek_m); return seek_pending_locked(seen); }
    bool read_before_seek(double t) {
        std::lock_guard<std::mutex> l(seek_m);
        if (seek_target_ < 0.0) return false;
        return t >= 0.0 && std::fabs(t - seek_from_) < std::fabs(t - seek_target_);
    }

    bool open_ctx(AVFormatContext **out, const std::string &url, std::string *err);
    void collect_tracks(AVFormatContext *fmt);
    void demux_muxed();
    void demux_split(Source &s, Queue &q, bool is_video);
    void video_loop(int my_gen);
    void audio_loop(int my_gen);
    AVPacket *pop(Queue &q, int my_gen);
    void push(Queue &q, AVPacket *pk, double t, unsigned seen);
    bool wait_picture(int64_t pts_ms);
    double pos_locked();
};

bool PlayerEngine::open_ctx(AVFormatContext **out, const std::string &url, std::string *err) {
    AVDictionary *o = nullptr;
    if (!is_local_uri(url)) {
        av_dict_set(&o, "rw_timeout", "8000000", 0);
        av_dict_set(&o, "reconnect", "1", 0);
        av_dict_set(&o, "reconnect_streamed", "1", 0);
        av_dict_set(&o, "http_persistent", "0", 0);
        av_dict_set(&o, "http_multiple", "0", 0);
        av_dict_set(&o, "user_agent", "Mozilla/5.0", 0);
    }
    AVFormatContext *ctx = avformat_alloc_context();
    if (!ctx) { av_dict_free(&o); *err = "avformat_alloc_context"; return false; }
    ctx->interrupt_callback.callback = [](void *p) -> int {
        return ((PlayerEngine *)p)->stop_.load() || g_sig ? 1 : 0;
    };
    ctx->interrupt_callback.opaque = this;
    int rc = avformat_open_input(&ctx, url.c_str(), nullptr, &o);
    av_dict_free(&o);
    if (rc < 0) {
        *err = "cannot open input: " + averr(rc);
        return false;
    }
    ctx->interrupt_callback.callback = [](void *p) -> int {
        return ((PlayerEngine *)p)->stop_.load() || g_sig ? 1 : 0;
    };
    ctx->interrupt_callback.opaque = this;
    rc = avformat_find_stream_info(ctx, nullptr);
    if (rc < 0 && !stop_) {
        avformat_close_input(&ctx);
        *err = "cannot read stream info: " + averr(rc);
        return false;
    }
    *out = ctx;
    return true;
}

void PlayerEngine::collect_tracks(AVFormatContext *fmt) {
    audio_tracks_.clear();
    sub_tracks_.clear();
    for (unsigned i = 0; i < fmt->nb_streams; i++) {
        AVStream *st = fmt->streams[i];
        AVCodecParameters *c = st->codecpar;
        AVDictionaryEntry *lang = av_dict_get(st->metadata, "language", nullptr, 0);
        AVDictionaryEntry *title = av_dict_get(st->metadata, "title", nullptr, 0);
        if (c->codec_type == AVMEDIA_TYPE_AUDIO) {
            TrackInfo t;
            t.stream_idx = (int)i;
            t.codec = avcodec_get_name(c->codec_id);
            t.lang = lang ? lang->value : "";
            t.title = title ? title->value : "";
            t.channels = c->ch_layout.nb_channels;
            t.sample_rate = c->sample_rate;
            audio_tracks_.push_back(t);
        } else if (c->codec_type == AVMEDIA_TYPE_SUBTITLE) {
            TrackInfo t;
            t.stream_idx = (int)i;
            t.codec = avcodec_get_name(c->codec_id);
            t.lang = lang ? lang->value : "";
            t.title = title ? title->value : "";
            sub_tracks_.push_back(t);
        }
    }
}

bool PlayerEngine::open(std::string *err) {
    split_audio_ = !cfg.audio_input.empty();
    warm_need_ = local ? 0.15 : 2.5;

    if (!open_ctx(&vs.fmt, cfg.input, err)) return false;
    vs.idx = av_find_best_stream(vs.fmt, AVMEDIA_TYPE_VIDEO, -1, -1, nullptr, 0);
    if (vs.idx < 0) {
        *err = "no video stream in input";
        return false;
    }
    {
        AVStream *st = vs.fmt->streams[vs.idx];
        vs.tb = st->time_base;
        vs.par = st->codecpar;
        if (st->start_time != AV_NOPTS_VALUE) vs.t0 = st->start_time * av_q2d(vs.tb);
        if (vs.fmt->duration > 0) vs.dur = (double)vs.fmt->duration / AV_TIME_BASE;
        else if (st->duration > 0) vs.dur = st->duration * av_q2d(vs.tb);
    }

    if (split_audio_) {
        if (!open_ctx(&as.fmt, cfg.audio_input, err)) return false;
        as.idx = av_find_best_stream(as.fmt, AVMEDIA_TYPE_AUDIO, -1, -1, nullptr, 0);
        if (as.idx < 0) { *err = "no audio stream in --audio-input"; return false; }
        collect_tracks(as.fmt);
    } else {
        collect_tracks(vs.fmt);
        if (cfg.audio_track >= 0 && cfg.audio_track < (int)vs.fmt->nb_streams &&
            vs.fmt->streams[cfg.audio_track]->codecpar->codec_type == AVMEDIA_TYPE_AUDIO) {
            as.idx = cfg.audio_track;
        } else {
            as.idx = av_find_best_stream(vs.fmt, AVMEDIA_TYPE_AUDIO, -1, -1, nullptr, 0);
        }
        as.fmt = vs.fmt;
    }

    if (as.idx >= 0) {
        AVStream *st = as.fmt->streams[as.idx];
        as.tb = st->time_base;
        as.par = st->codecpar;
        if (st->start_time != AV_NOPTS_VALUE) as.t0 = st->start_time * av_q2d(as.tb);
        if (as.fmt->duration > 0) as.dur = (double)as.fmt->duration / AV_TIME_BASE;
    }

    dur_ = std::max(vs.dur, as.dur);

    if (cfg.start > 0.5) {
        av_seek_frame(vs.fmt, -1, (int64_t)(cfg.start * AV_TIME_BASE), AVSEEK_FLAG_BACKWARD);
        if (split_audio_ && as.fmt)
            av_seek_frame(as.fmt, -1, (int64_t)(cfg.start * AV_TIME_BASE), AVSEEK_FLAG_BACKWARD);
    }

    i78::VideoConfig vcfg;
    vcfg.mode = parse_video_mode();
    vcfg.frame_file = cfg.frame_file;
    vcfg.max_w = cfg.max_w;
    vcfg.max_h = cfg.max_h;
    vcfg.nv12 = cfg.nv12;
    if (!video.init(vcfg, vs.par, err)) return false;

    std::string audio_error;
    if (as.par && !audio.start(as.par, cfg.gain_db, cfg.even, cfg.volume, &audio_error)) {
        /* Audio routing can be unavailable while the HMI / AudioManager is
         * still starting. Do not make a valid video fail because SmartX is
         * temporarily unavailable: close the partial audio decoder and keep
         * playing video-only. The app receives the reason in the open event. */
        fprintf(stderr, "audio unavailable; continuing video-only: %s\n", audio_error.c_str());
        audio.close();
        as.idx = -1;
        as.par = nullptr;
    }

    /* Build tracks JSON arrays */
    std::string atracks = "[";
    for (size_t i = 0; i < audio_tracks_.size(); i++) {
        const auto &t = audio_tracks_[i];
        char item[320];
        snprintf(item, sizeof item, "%s{\"id\":%d,\"codec\":\"%s\",\"lang\":\"%s\",\"title\":\"%s\",\"ch\":%d,\"rate\":%d}",
                 i ? "," : "", t.stream_idx, json_esc(t.codec, 32).c_str(), json_esc(t.lang, 16).c_str(),
                 json_esc(t.title, 64).c_str(), t.channels, t.sample_rate);
        atracks += item;
    }
    atracks += "]";

    std::string stracks = "[";
    for (size_t i = 0; i < sub_tracks_.size(); i++) {
        const auto &t = sub_tracks_[i];
        char item[256];
        snprintf(item, sizeof item, "%s{\"id\":%d,\"codec\":\"%s\",\"lang\":\"%s\",\"title\":\"%s\"}",
                 i ? "," : "", t.stream_idx, json_esc(t.codec, 32).c_str(), json_esc(t.lang, 16).c_str(),
                 json_esc(t.title, 64).c_str());
        stracks += item;
    }
    stracks += "]";

    emitf("{\"ev\":\"open\",\"w\":%d,\"h\":%d,\"dur\":%.2f,\"vcodec\":\"%s\",\"hw\":%s,\"nv12\":%s,"
          "\"audio_idx\":%d,\"audio_tracks\":%s,\"sub_tracks\":%s,\"audio\":\"%s\",\"audio_error\":\"%s\"}",
          vs.par->width, vs.par->height, dur_, avcodec_get_name(vs.par->codec_id),
          video.is_hw() ? "true" : "false", cfg.nv12 ? "true" : "false",
          as.idx, atracks.c_str(), stracks.c_str(), json_esc(audio.device(), 80).c_str(),
          json_esc(audio_error, 240).c_str());

    last_read_ = mono();
    last_tick_ = mono();
    warm_ = mono();
    warm_deadline_ = warm_ + (local ? 1.0 : 5.0);
    return true;
}

void PlayerEngine::start() {
    if (split_audio_) {
        vdemux_ = std::thread(&PlayerEngine::demux_split, this, std::ref(vs), std::ref(vq), true);
        ademux_ = std::thread(&PlayerEngine::demux_split, this, std::ref(as), std::ref(aq), false);
    } else {
        vdemux_ = std::thread(&PlayerEngine::demux_muxed, this);
    }
    vdec_ = std::thread(&PlayerEngine::video_loop, this, gen_.load());
    if (as.idx >= 0)
        adec_ = std::thread(&PlayerEngine::audio_loop, this, gen_.load());
}

void PlayerEngine::stop() {
    if (stopped_) return;
    stopped_ = true;
    stop_ = true;
    /* Close ALSA device before waiting on threads */
    audio.close();
    vq.cv.notify_all();
    aq.cv.notify_all();
    eof_cv_.notify_all();
    if (vdemux_.joinable()) vdemux_.join();
    if (ademux_.joinable()) ademux_.join();
    if (vdec_.joinable()) vdec_.join();
    if (adec_.joinable()) adec_.join();
    video.close_file();
    if (split_audio_ && as.fmt) avformat_close_input(&as.fmt);
    if (vs.fmt) avformat_close_input(&vs.fmt);
    as.fmt = nullptr;
    vs.fmt = nullptr;
}

void PlayerEngine::request_seek(double s) {
    if (s < 0.0) s = 0.0;
    if (dur_ > 0.0 && s > dur_) s = dur_;
    const int g = ++gen_;
    done_ = 0;
    {
        std::lock_guard<std::mutex> l(seek_m);
        seek_from_ = pos_locked();
        seek_target_ = s;
        seek_seq_++;
    }
    wait_pos_ = s;
    warm_ = mono();
    warm_need_ = local ? 0.15 : 0.8;
    warm_deadline_ = warm_ + (local ? 1.0 : 2.5);
    warm_done_ = false;
    clock.reset((unsigned)g);
    vq.clear();
    aq.clear();
    eof_cv_.notify_all();
}

void PlayerEngine::request_audio_track(int stream_idx) {
    if (split_audio_ || !vs.fmt) return;
    if (stream_idx < 0 || stream_idx >= (int)vs.fmt->nb_streams) return;
    if (vs.fmt->streams[stream_idx]->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) return;
    {
        std::lock_guard<std::mutex> l(atrack_m_);
        pending_atrack_ = stream_idx;
    }
    /* Seek to current position to align demuxer/decoders onto the new audio track cleanly */
    request_seek(pos_locked());
}

void PlayerEngine::push(Queue &q, AVPacket *pk, double t, unsigned seen) {
    std::unique_lock<std::mutex> l(q.m);
    const double cap = cfg.buffer_s;
    q.cv.wait(l, [&] {
        const double c = clock.now();
        const bool full_s = c >= 0.0 && q.last >= 0.0 && q.last - c >= cap;
        const bool full_b = q.bytes >= cfg.buffer_mb * 1024u * 1024u;
        return stop_ || seek_pending_locked(seen) || (!full_s && !full_b);
    });
    if (stop_ || seek_pending_locked(seen)) {
        av_packet_free(&pk);
        return;
    }
    if (t >= 0.0) q.last = t;
    q.bytes += (size_t)pk->size;
    q.q.push_back(pk);
    last_read_ = mono();
    q.cv.notify_all();
}

AVPacket *PlayerEngine::pop(Queue &q, int my_gen) {
    std::unique_lock<std::mutex> l(q.m);
    q.cv.wait(l, [&] { return stop_ || gen_.load() != my_gen || !q.q.empty() || q.eof; });
    if (stop_ || gen_.load() != my_gen || q.q.empty()) return nullptr;
    AVPacket *pk = q.q.front();
    q.q.pop_front();
    q.bytes -= (size_t)pk->size;
    q.cv.notify_all();
    return pk;
}

void PlayerEngine::demux_muxed() {
    unsigned seen = 0;
    {
        std::lock_guard<std::mutex> l(seek_m);
        seen = seek_seq_;
    }
    while (!stop_) {
        bool do_seek = false;
        double target = 0.0;
        {
            std::lock_guard<std::mutex> l(seek_m);
            if (seek_seq_ != seen) {
                seen = seek_seq_;
                target = seek_target_;
                do_seek = true;
            }
        }
        if (do_seek) {
            {
                std::lock_guard<std::mutex> al(atrack_m_);
                if (pending_atrack_ >= 0) {
                    as.idx = pending_atrack_;
                    as.tb = vs.fmt->streams[as.idx]->time_base;
                    as.par = vs.fmt->streams[as.idx]->codecpar;
                    as.t0 = vs.fmt->streams[as.idx]->start_time != AV_NOPTS_VALUE
                                ? vs.fmt->streams[as.idx]->start_time * av_q2d(as.tb)
                                : 0.0;
                    pending_atrack_ = -1;
                    std::string aerr;
                    if (audio.switch_stream(as.par, &aerr)) {
                        emitf("{\"ev\":\"audio_track\",\"id\":%d,\"codec\":\"%s\"}",
                              as.idx, avcodec_get_name(as.par->codec_id));
                    }
                }
            }
            const int rc = av_seek_frame(vs.fmt, -1, (int64_t)(target * AV_TIME_BASE), AVSEEK_FLAG_BACKWARD);
            emitf("{\"ev\":\"seek\",\"pos\":%.2f,\"ok\":%s}", target, rc >= 0 ? "true" : "false");
            vq.clear();
            aq.clear();
            video.reset();
            audio.flush();
            if (vdec_.joinable()) vdec_.join();
            if (adec_.joinable()) adec_.join();
            const int ng = gen_.load();
            vdec_ = std::thread(&PlayerEngine::video_loop, this, ng);
            if (as.idx >= 0) adec_ = std::thread(&PlayerEngine::audio_loop, this, ng);
        }

        AVPacket *pk = av_packet_alloc();
        int rc = av_read_frame(vs.fmt, pk);
        if (rc < 0) {
            av_packet_free(&pk);
            if (seek_pending(seen)) continue;
            if (rc == AVERROR_EOF) {
                { std::lock_guard<std::mutex> l(vq.m); vq.eof = true; vq.cv.notify_all(); }
                { std::lock_guard<std::mutex> l(aq.m); aq.eof = true; aq.cv.notify_all(); }
                std::unique_lock<std::mutex> el(eof_m_);
                eof_cv_.wait(el, [&] { return stop_ || ended_ || fatal_ || seek_pending(seen); });
                if (!stop_ && !ended_ && !fatal_ && seek_pending(seen)) continue;
                break;
            }
            if (!stop_) {
                { std::lock_guard<std::mutex> l(vq.m); vq.eof = true; vq.cv.notify_all(); }
                { std::lock_guard<std::mutex> l(aq.m); aq.eof = true; aq.cv.notify_all(); }
                if (error_.empty()) error_ = averr(rc);
            }
            break;
        }
        if (pk->stream_index == vs.idx) {
            const double t = ts_sec(pk->pts != AV_NOPTS_VALUE ? pk->pts : pk->dts, vs.tb) - vs.t0;
            push(vq, pk, t, seen);
        } else if (pk->stream_index == as.idx) {
            const double t = ts_sec(pk->pts != AV_NOPTS_VALUE ? pk->pts : pk->dts, as.tb) - as.t0;
            push(aq, pk, t, seen);
        } else {
            av_packet_free(&pk);
        }
    }
    if (vdec_.joinable()) vdec_.join();
    if (adec_.joinable()) adec_.join();
}

void PlayerEngine::demux_split(Source &s, Queue &q, bool is_video) {
    unsigned seen = 0;
    {
        std::lock_guard<std::mutex> l(seek_m);
        seen = seek_seq_;
    }
    while (!stop_) {
        bool do_seek = false;
        double target = 0.0;
        {
            std::lock_guard<std::mutex> l(seek_m);
            if (seek_seq_ != seen) {
                seen = seek_seq_;
                target = seek_target_;
                do_seek = true;
            }
        }
        if (do_seek) {
            const int rc = avformat_seek_file(s.fmt, -1, INT64_MIN,
                                              (int64_t)(target * AV_TIME_BASE), INT64_MAX, 0);
            if (is_video) {
                emitf("{\"ev\":\"seek\",\"pos\":%.2f,\"ok\":%s}", target, rc >= 0 ? "true" : "false");
                if (vdec_.joinable()) vdec_.join();
                vdec_ = std::thread(&PlayerEngine::video_loop, this, gen_.load());
            } else {
                if (adec_.joinable()) adec_.join();
                adec_ = std::thread(&PlayerEngine::audio_loop, this, gen_.load());
            }
        }
        AVPacket *pk = av_packet_alloc();
        int rc = av_read_frame(s.fmt, pk);
        if (rc < 0) {
            av_packet_free(&pk);
            if (seek_pending(seen)) continue;
            if (rc == AVERROR_EOF) {
                { std::lock_guard<std::mutex> l(q.m); q.eof = true; q.cv.notify_all(); }
                std::unique_lock<std::mutex> el(eof_m_);
                eof_cv_.wait(el, [&] { return stop_ || ended_ || fatal_ || seek_pending(seen); });
                if (!stop_ && !ended_ && !fatal_ && seek_pending(seen)) continue;
                break;
            }
            { std::lock_guard<std::mutex> l(q.m); q.eof = true; q.cv.notify_all(); }
            if (!stop_ && error_.empty()) error_ = averr(rc);
            break;
        }
        if (pk->stream_index != s.idx) { av_packet_free(&pk); continue; }
        const double t = ts_sec(pk->pts != AV_NOPTS_VALUE ? pk->pts : pk->dts, s.tb) - s.t0;
        push(q, pk, t, seen);
    }
    if (is_video && vdec_.joinable()) vdec_.join();
    if (!is_video && adec_.joinable()) adec_.join();
}

bool PlayerEngine::wait_picture(int64_t pts_ms) {
    if (pts_ms < 0) return true;
    const double pts = pts_ms / 1000.0;
    for (;;) {
        if (stop_) return false;
        const double now = clock.now();
        if (now < 0.0) {
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
            continue;
        }
        const double diff = pts - now;
        if (diff < -0.25) return false;
        if (diff <= 0.004) return true;
        const double step = std::min(diff, 0.02);
        std::this_thread::sleep_for(std::chrono::microseconds((int)(step * 1e6)));
    }
}

void PlayerEngine::video_loop(int my_gen) {
    AVBSFContext *bsf = nullptr;
    if (video.is_hw() && vs.par->codec_id == AV_CODEC_ID_H264 && vs.par->extradata_size > 0) {
        const AVBitStreamFilter *f = av_bsf_get_by_name("h264_mp4toannexb");
        if (f && av_bsf_alloc(f, &bsf) >= 0) {
            avcodec_parameters_copy(bsf->par_in, vs.par);
            bsf->time_base_in = vs.tb;
            if (av_bsf_init(bsf) < 0) { av_bsf_free(&bsf); bsf = nullptr; }
        }
    }

    video.set_wait([&](int64_t pts_ms) {
        if (stop_ || gen_.load() != my_gen) return false;
        if (pts_ms >= 0) clock.anchor(pts_ms / 1000.0, (unsigned)my_gen);
        return wait_picture(pts_ms);
    });

    while (!stop_ && gen_.load() == my_gen) {
        AVPacket *pk = pop(vq, my_gen);
        if (!pk) break;
        const double t = ts_sec(pk->pts != AV_NOPTS_VALUE ? pk->pts : pk->dts, vs.tb) - vs.t0;
        if (gen_.load() != my_gen || read_before_seek(t)) {
            av_packet_free(&pk);
            continue;
        }
        if (t >= 0.0) clock.anchor(t, (unsigned)my_gen);

        std::string err;
        if (bsf) {
            if (av_bsf_send_packet(bsf, pk) == 0) {
                av_packet_free(&pk);
                AVPacket *out = av_packet_alloc();
                while (!stop_ && gen_.load() == my_gen && av_bsf_receive_packet(bsf, out) == 0) {
                    const double ot = ts_sec(out->pts != AV_NOPTS_VALUE ? out->pts : out->dts, vs.tb) - vs.t0;
                    const int64_t pts_ms = ot >= 0.0 ? (int64_t)llround(ot * 1000.0) : -1;
                    if (!video.feed(out, pts_ms, &err)) {
                        error_ = err;
                        fatal_ = true;
                        break;
                    }
                    av_packet_unref(out);
                }
                av_packet_free(&out);
            } else {
                av_packet_free(&pk);
            }
        } else {
            const int64_t pts_ms = t >= 0.0 ? (int64_t)llround(t * 1000.0) : -1;
            if (!video.feed(pk, pts_ms, &err)) {
                error_ = err;
                fatal_ = true;
            }
            av_packet_free(&pk);
        }
        if (fatal_) break;
    }

    if (!stop_ && !fatal_ && gen_.load() == my_gen) video.flush();
    if (bsf) av_bsf_free(&bsf);
    if (gen_.load() == my_gen && done_.fetch_add(1) + 1 == (as.idx >= 0 ? 2 : 1)) {
        ended_ = true;
        eof_cv_.notify_all();
    }
}

void PlayerEngine::audio_loop(int my_gen) {
    while (!stop_ && gen_.load() == my_gen) {
        AVPacket *pk = pop(aq, my_gen);
        if (!pk) break;
        const double t = ts_sec(pk->pts != AV_NOPTS_VALUE ? pk->pts : pk->dts, as.tb) - as.t0;
        if (gen_.load() != my_gen || read_before_seek(t)) {
            av_packet_free(&pk);
            continue;
        }
        if (t >= 0.0) {
            clock.anchor(t, (unsigned)my_gen);
            const double delay_s = audio_delay_ms_.load() / 1000.0;
            double diff = (t + delay_s - 0.05) - clock.now();
            while (diff > 0.01 && !stop_ && gen_.load() == my_gen) {
                std::this_thread::sleep_for(std::chrono::milliseconds((int)std::min(20.0, diff * 1000.0)));
                diff = (t + delay_s - 0.05) - clock.now();
            }
            if (stop_ || gen_.load() != my_gen) { av_packet_free(&pk); break; }
            if (diff < -0.30) { av_packet_free(&pk); continue; }
        }
        std::string err;
        if (!audio.feed(pk, &err)) {
            error_ = err;
            fatal_ = true;
            av_packet_free(&pk);
            break;
        }
        av_packet_free(&pk);
    }
    if (gen_.load() == my_gen && done_.fetch_add(1) + 1 == 2) {
        ended_ = true;
        eof_cv_.notify_all();
    }
}

double PlayerEngine::pos_locked() {
    const double c = clock.now();
    return c >= 0.0 ? c : wait_pos_;
}

double PlayerEngine::position() { return pos_locked(); }

bool PlayerEngine::tick() {
    const double now = mono();
    if (now - last_tick_ < 0.5) return false;
    last_tick_ = now;

    double qv = 0.0, qa = 0.0;
    bool veof = false, aeof = false;
    const double cnow = clock.now();
    {
        std::lock_guard<std::mutex> l(vq.m);
        veof = vq.eof;
        if (cnow >= 0.0 && vq.last >= 0.0) qv = vq.last - cnow;
    }
    {
        std::lock_guard<std::mutex> l(aq.m);
        aeof = aq.eof;
        if (cnow >= 0.0 && aq.last >= 0.0) qa = aq.last - cnow;
    }
    const double ahead = as.idx >= 0 ? std::min(qv, qa) : qv;
    const bool qeof = veof && (as.idx < 0 || aeof);
    const bool held = clock.is_held();

    if (cnow >= 0.0 && !warm_done_) {
        const bool waited = warm_deadline_ > 0.0 && now >= warm_deadline_;
        if (ahead >= warm_need_ || qeof || waited) {
            if (held) clock.set_held(false);
            warm_done_ = true;
        } else if (!held) {
            clock.set_held(true);
        }
    } else if (cnow >= 0.0 && !held && !qeof && ahead < 0.1) {
        clock.set_held(true);
        rebuffers_++;
        emitf("{\"ev\":\"rebuffer\",\"pos\":%.2f,\"n\":%d}", pos_locked(), rebuffers_);
    } else if (held && (ahead > (local ? 0.5 : 3.0) || qeof)) {
        clock.set_held(false);
    }

    const bool stalled = !local && !stop_ && !ended_ && !clock.is_paused() && cnow >= 0.0 &&
                         (now - last_read_ > 4.0) && !qeof && ahead < 1.0 &&
                         (dur_ <= 0.0 || pos_locked() < dur_ - 2.0);

    emitf("{\"ev\":\"tick\",\"pos\":%.2f,\"dur\":%.2f,\"buf\":%.2f,\"paused\":%s,\"video\":%s,"
          "\"frames\":%llu,\"late\":%llu,\"adrop\":%llu,\"afull\":%llu,\"limited\":%llu,\"rebuf\":%d,"
          "\"axrun\":%llu,\"afill\":%d,\"acomp\":%d}",
          pos_locked(), dur_, std::max(0.0, ahead),
          clock.is_paused() ? "true" : "false", video.enabled() ? "true" : "false",
          video.shown(), video.dropped(), audio.late_drops(), audio.full_drops(),
          audio.limited_samples(), rebuffers_, audio.xruns(), audio.fill_ms(), audio.compensation());
    return stalled;
}

int drop_root() {
    struct passwd *pw = getpwnam("nobody");
    if (!pw || pw->pw_uid == 0) { fprintf(stderr, "idrive78-player-engine: refused: no user nobody\n"); return -1; }
    const uid_t uid = pw->pw_uid;
    const gid_t gid = pw->pw_gid;
    struct group *gr = getgrnam("video");
    if (!gr || gr->gr_gid == 0) { fprintf(stderr, "idrive78-player-engine: refused: no group video\n"); return -1; }
    const gid_t gv = gr->gr_gid;
    gr = getgrnam("mgu_alsa");
    if (!gr || gr->gr_gid == 0) { fprintf(stderr, "idrive78-player-engine: refused: no group mgu_alsa\n"); return -1; }
    const gid_t ga = gr->gr_gid;
    if (geteuid() != 0) { fprintf(stderr, "idrive78-player-engine: refused: not started as root\n"); return -1; }

    gid_t groups[2] = {gv, ga};
    for (int c = 0; c < 64; c++) {
        if (prctl(PR_CAPBSET_READ, c, 0, 0, 0) < 0) break;
        if (prctl(PR_CAPBSET_DROP, c, 0, 0, 0) != 0 && errno != EPERM) {
            fprintf(stderr, "idrive78-player-engine: refused: capbset drop %d: %s\n", c, strerror(errno));
            return -1;
        }
    }
    if (setgroups(2, groups) != 0 || setgid(gid) != 0 || setuid(uid) != 0) {
        fprintf(stderr, "idrive78-player-engine: refused: drop uid/gid: %s\n", strerror(errno));
        return -1;
    }
    if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) != 0 && errno != EINVAL) return -1;
    {
        struct __user_cap_header_struct h = {_LINUX_CAPABILITY_VERSION_3, 0};
        struct __user_cap_data_struct d[2];
        memset(d, 0, sizeof d);
        if (syscall(SYS_capset, &h, d) != 0) return -1;
    }
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
    if (getuid() != uid || geteuid() != uid || setuid(0) == 0 || seteuid(0) == 0) return -1;

    gid_t got[8];
    const int n = getgroups(8, got);
    emitf("{\"ev\":\"user\",\"uid\":%u,\"gid\":%u,\"groups\":[%u,%u],\"ngroups\":%d}",
          (unsigned)getuid(), (unsigned)getgid(), (unsigned)got[0], (unsigned)(n > 1 ? got[1] : 0), n);
    return 0;
}

std::vector<std::string> read_lines(std::string &buf) {
    std::vector<std::string> out;
    size_t p;
    while ((p = buf.find('\n')) != std::string::npos) {
        out.push_back(buf.substr(0, p));
        buf.erase(0, p + 1);
    }
    return out;
}

void usage() {
    fprintf(stderr, "usage: idrive78-player-engine --input PATH_OR_URL [--audio-input URL]\n"
                    "                              [--frame-file PATH] [--start S] [--buffer S]\n"
                    "                              [--max-w W] [--max-h H] [--nv12]\n"
                    "                              [--gain DB] [--even] [--volume 0..1] [--audio-track IDX]\n");
}

}  // namespace

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGTERM, &sa, nullptr);
    sigaction(SIGINT, &sa, nullptr);
    sigaction(SIGHUP, &sa, nullptr);

    Config cfg;
    for (int i = 1; i < argc; i++) {
        std::string a = argv[i];
        auto val = [&]() -> std::string { return i + 1 < argc ? argv[++i] : std::string(); };
        if (a == "--input") cfg.input = val();
        else if (a == "--audio-input") cfg.audio_input = val();
        else if (a == "--frame-file") cfg.frame_file = val();
        else if (a == "--start") cfg.start = atof(val().c_str());
        else if (a == "--buffer") cfg.buffer_s = atof(val().c_str());
        else if (a == "--max-w") cfg.max_w = (uint32_t)atoi(val().c_str());
        else if (a == "--max-h") cfg.max_h = (uint32_t)atoi(val().c_str());
        else if (a == "--nv12") cfg.nv12 = true;
        else if (a == "--gain") cfg.gain_db = atof(val().c_str());
        else if (a == "--even") cfg.even = true;
        else if (a == "--volume") cfg.volume = atof(val().c_str());
        else if (a == "--audio-track") cfg.audio_track = atoi(val().c_str());
        else { usage(); return 2; }
    }
    if (cfg.input.empty()) { usage(); return 2; }
    cfg.buffer_s = cfg.buffer_s < 2.0 ? 2.0 : cfg.buffer_s > 30.0 ? 30.0 : cfg.buffer_s;

    if (drop_root() != 0) return 126;

    struct stat in_st{};
    const bool watch_stdin = (fstat(0, &in_st) == 0) && (S_ISFIFO(in_st.st_mode) || S_ISSOCK(in_st.st_mode));
    if (watch_stdin) fcntl(0, F_SETFL, fcntl(0, F_GETFL) | O_NONBLOCK);

    PlayerEngine engine(cfg);
    std::string err;
    if (!engine.open(&err)) {
        if (g_sig) return 0;
        emitf("{\"ev\":\"error\",\"error\":\"%s\"}", json_esc(err).c_str());
        return 1;
    }

    engine.start();
    bool quit = false, finished = false;
    std::string stdin_buf;

    while (!quit) {
        if (watch_stdin) {
            struct pollfd p = {0, POLLIN, 0};
            int pr = poll(&p, 1, 100);
            if (pr > 0) {
                char buf[512];
                ssize_t n = read(0, buf, sizeof buf);
                if (n > 0) stdin_buf.append(buf, (size_t)n);
                else if (n == 0) { quit = true; break; }
            } else if (pr < 0 && errno != EINTR) {
                quit = true;
                break;
            }
        } else {
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
        }

        for (const std::string &line : read_lines(stdin_buf)) {
            if (line == "quit") quit = true;
            else if (line == "pause") engine.set_paused(true);
            else if (line == "resume") engine.set_paused(false);
            else if (line == "video on") engine.set_video_on(true);
            else if (line == "video off") engine.set_video_on(false);
            else if (line == "even on") engine.set_even(true);
            else if (line == "even off") engine.set_even(false);
            else if (line.compare(0, 5, "seek ") == 0) engine.request_seek(atof(line.c_str() + 5));
            else if (line.compare(0, 5, "gain ") == 0) engine.set_gain_db(atof(line.c_str() + 5));
            else if (line.compare(0, 7, "volume ") == 0) engine.set_volume(atof(line.c_str() + 7));
            else if (line.compare(0, 12, "audio_delay ") == 0) engine.set_audio_delay_ms(atoi(line.c_str() + 12));
            else if (line.compare(0, 12, "audio_track ") == 0) engine.request_audio_track(atoi(line.c_str() + 12));
        }

        if (g_sig) { quit = true; break; }
        if (engine.fatal()) break;
        engine.tick();
        if (engine.ended()) { finished = true; break; }
    }

    const double pos = engine.position();
    const std::string etext = engine.error();
    engine.stop();

    if (finished && etext.empty()) {
        emitf("{\"ev\":\"end\",\"pos\":%.2f}", pos);
        emitf("{\"ev\":\"stop\"}");
        return 0;
    }
    if (quit) {
        emitf("{\"ev\":\"stop\"}");
        return 0;
    }
    emitf("{\"ev\":\"error\",\"error\":\"%s\"}", json_esc(etext.empty() ? "playback error" : etext).c_str());
    return 1;
}
