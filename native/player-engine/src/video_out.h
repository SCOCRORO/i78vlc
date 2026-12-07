// SPDX-License-Identifier: GPL-3.0-or-later
#ifndef IDRIVE78_VIDEO_OUT_H
#define IDRIVE78_VIDEO_OUT_H

#include <stdint.h>
#include <atomic>
#include <functional>
#include <string>

extern "C" {
#include <libavcodec/avcodec.h>
}

namespace i78 {

enum class VideoMode { Auto, Msdk, Sw, Off };

struct VideoConfig {
    VideoMode mode = VideoMode::Auto;
    std::string frame_file = "/dev/shm/mgu-video-idrive78";
    uint32_t max_w = 1920;
    uint32_t max_h = 1080;
    bool nv12 = false;      /* true when mgu-render advertises CAP_VIDEO_NV12 (256) */
};

class VideoOut {
public:
    using WaitFn = std::function<bool(int64_t pts_ms)>;

    ~VideoOut();
    bool init(const VideoConfig &cfg, AVCodecParameters *par, std::string *err);
    void set_wait(WaitFn fn) { wait_ = std::move(fn); }

    /* Enables/disables frame writing (false = Podcast / Audio-Only mode). */
    void set_enabled(bool on) { enabled_.store(on); }
    bool enabled() const { return enabled_.load(); }

    /* Feeds a demuxed packet (H.264 Annex-B or native codec packet). */
    bool feed(const AVPacket *pkt, int64_t pts_ms, std::string *err);
    void flush();
    void reset();
    void close_file();

    bool is_hw() const { return hw_active_; }
    uint32_t out_w() const { return w_; }
    uint32_t out_h() const { return h_; }
    unsigned long long shown() const { return shown_; }
    unsigned long long dropped() const { return dropped_; }

private:
    struct Impl;
    Impl *p_ = nullptr;
    WaitFn wait_;
    std::atomic<bool> enabled_{true};
    bool hw_active_ = false;
    uint32_t w_ = 0, h_ = 0;
    unsigned long long shown_ = 0, dropped_ = 0;

    bool init_sw(AVCodecParameters *par, std::string *err);
    bool feed_sw(const AVPacket *pkt, int64_t pts_ms, std::string *err);
    bool ensure_mgvf(uint32_t w, uint32_t h, uint32_t matrix, uint32_t full, std::string *err);
};

}  // namespace i78

#endif
