// SPDX-License-Identifier: GPL-3.0-or-later
#include "video_out.h"

#include <algorithm>
#include <memory>
#include <string.h>
#include <unistd.h>
#include <vector>

extern "C" {
#include <libavutil/pixdesc.h>
#include <libswscale/swscale.h>
}

#include "decoder_msdk.h"
#include "mgvf.h"

namespace i78 {

namespace {

bool is_hw_8bit(const AVCodecParameters *par) {
    if (!par) return false;
    if (par->codec_id != AV_CODEC_ID_H264 && par->codec_id != AV_CODEC_ID_VP9)
        return false;
    if (par->format == AV_PIX_FMT_NONE) return true;
    const AVPixFmtDescriptor *d = av_pix_fmt_desc_get((AVPixelFormat)par->format);
    if (!d) return true;
    return d->comp[0].depth <= 8;
}

void extract_colors(const AVCodecParameters *par, const AVFrame *fr, uint32_t h, uint32_t *matrix, uint32_t *full) {
    AVColorSpace cs = fr ? fr->colorspace : (par ? par->color_space : AVCOL_SPC_UNSPECIFIED);
    AVColorRange cr = fr ? fr->color_range : (par ? par->color_range : AVCOL_RANGE_UNSPECIFIED);
    if (cs == AVCOL_SPC_BT470BG || cs == AVCOL_SPC_SMPTE170M) *matrix = 0;
    else if (cs == AVCOL_SPC_BT709) *matrix = 1;
    else *matrix = (h >= 720) ? 1u : 0u;
    *full = (cr == AVCOL_RANGE_JPEG) ? 1u : 0u;
}

void compute_target_size(int sw, int sh, uint32_t max_w, uint32_t max_h, uint32_t *ow, uint32_t *oh) {
    if (sw <= 0 || sh <= 0) { *ow = 1280; *oh = 720; return; }
    uint32_t w = (uint32_t)sw & ~1u;
    uint32_t h = (uint32_t)sh & ~1u;
    if (max_w > 2048) max_w = 2048;
    if (max_h > 2048) max_h = 2048;
    /* Cap to max_w x max_h and renderer's 12 MiB limit (w*h*3 <= 12 MiB) */
    while (w > max_w || h > max_h || (size_t)w * h * 3 > ytdec::kMgvfAppLimit) {
        double sx = (double)max_w / w;
        double sy = (double)max_h / h;
        double s = std::min(sx, sy);
        if (s >= 1.0) s = 0.9;
        w = ((uint32_t)(w * s)) & ~1u;
        h = ((uint32_t)(h * s)) & ~1u;
        if (w < 16) w = 16;
        if (h < 16) h = 16;
        if (w <= max_w && h <= max_h && (size_t)w * h * 3 <= ytdec::kMgvfAppLimit) break;
    }
    *ow = std::max(16u, w);
    *oh = std::max(16u, h);
}

}  // namespace

struct VideoOut::Impl {
    VideoConfig cfg;
    AVCodecParameters *par = nullptr;
    /* Software path */
    AVCodecContext *ctx = nullptr;
    AVFrame *fr = nullptr;
    SwsContext *sws = nullptr;
    int sw = 0, sh = 0;
    AVPixelFormat sf = AV_PIX_FMT_NONE;
    uint32_t tw = 0, th = 0;
    std::vector<uint8_t> buf;
    /* Hardware MSDK path */
    std::unique_ptr<woc::Decoder> dec;
    bool vp9 = false;
    /* MGVF ring */
    ytdec::Mgvf mgvf;
    bool file_open = false;
    uint32_t matrix = 1, full = 0;
};

VideoOut::~VideoOut() {
    if (!p_) return;
    if (p_->ctx) avcodec_free_context(&p_->ctx);
    if (p_->fr) av_frame_free(&p_->fr);
    if (p_->sws) sws_freeContext(p_->sws);
    if (p_->dec) p_->dec->shutdown();
    p_->mgvf.close();
    delete p_;
}

bool VideoOut::init(const VideoConfig &cfg, AVCodecParameters *par, std::string *err) {
    p_ = new Impl;
    p_->cfg = cfg;
    p_->par = par;
    extract_colors(par, nullptr, par ? (uint32_t)par->height : 720, &p_->matrix, &p_->full);

    if (cfg.mode == VideoMode::Off) {
        hw_active_ = false;
        return true;
    }

    if ((cfg.mode == VideoMode::Auto || cfg.mode == VideoMode::Msdk) && is_hw_8bit(par)) {
        std::unique_ptr<woc::Decoder> dec(new woc::Decoder());
        std::string e;
        uint32_t max_w = std::min(cfg.max_w, 2048u);
        uint32_t max_h = std::min(cfg.max_h, 2048u);
        if ((size_t)max_w * max_h * 3 > ytdec::kMgvfAppLimit) {
            max_w = 1920;
            max_h = 1080;
        }
        bool ok = dec->init("/dev/dri/renderD128", max_w, max_h, false, true, &e);
        if (ok && par->codec_id == AV_CODEC_ID_VP9) {
            ok = dec->use_vp9(&e);
            p_->vp9 = ok;
        }
        if (ok) {
            p_->dec = std::move(dec);
            hw_active_ = true;
            return true;
        }
        if (cfg.mode == VideoMode::Msdk) {
            *err = "MSDK init failed: " + e;
            return false;
        }
        /* Auto mode: seamlessly fall back to software decoder */
    } else if (cfg.mode == VideoMode::Msdk) {
        *err = std::string("MSDK unsupported codec: ") + avcodec_get_name(par->codec_id);
        return false;
    }

    return init_sw(par, err);
}

bool VideoOut::init_sw(AVCodecParameters *par, std::string *err) {
    hw_active_ = false;
    const AVCodec *c = avcodec_find_decoder(par->codec_id);
    if (!c) {
        *err = std::string("no video decoder for ") + avcodec_get_name(par->codec_id);
        return false;
    }
    p_->ctx = avcodec_alloc_context3(c);
    if (!p_->ctx || avcodec_parameters_to_context(p_->ctx, par) < 0) {
        *err = "avcodec_alloc_context3/parameters failed";
        return false;
    }
    p_->ctx->pkt_timebase = AVRational{1, 1000};
    p_->ctx->thread_count = 2;
    if (avcodec_open2(p_->ctx, c, nullptr) < 0) {
        *err = "avcodec_open2 failed";
        return false;
    }
    p_->fr = av_frame_alloc();
    if (!p_->fr) {
        *err = "av_frame_alloc failed";
        return false;
    }
    return true;
}

bool VideoOut::ensure_mgvf(uint32_t w, uint32_t h, uint32_t matrix, uint32_t full, std::string *err) {
    if (!p_->file_open || w != w_ || h != h_) {
        if (p_->file_open) {
            p_->mgvf.close();
            p_->file_open = false;
        }
        std::string ferr, fwarn;
        const ytdec::MgvfFormat fmt = p_->cfg.nv12 ? ytdec::MgvfFormat::NV12 : ytdec::MgvfFormat::I420;
        if (!p_->mgvf.open(p_->cfg.frame_file.c_str(), w, h, 3, fmt, matrix, full, &ferr, &fwarn)) {
            *err = "frame file: " + ferr;
            return false;
        }
        p_->file_open = true;
        w_ = w;
        h_ = h;
        p_->matrix = matrix;
        p_->full = full;
    } else if (matrix != p_->matrix || full != p_->full) {
        p_->mgvf.set_colors(matrix, full);
        p_->matrix = matrix;
        p_->full = full;
    }
    return true;
}

bool VideoOut::feed(const AVPacket *pkt, int64_t pts_ms, std::string *err) {
    if (!p_) { *err = "video not initialized"; return false; }
    if (p_->cfg.mode == VideoMode::Off) {
        if (wait_ && !wait_(pts_ms)) dropped_++;
        else shown_++;
        return true;
    }

    if (hw_active_ && p_->dec) {
        const bool want_pic = enabled_.load();
        std::string e;
        const bool ok = p_->dec->feed(pkt->data, (size_t)pkt->size, [&](const woc::VideoFrame &f) {
            if (!want_pic || !f.y || !f.uv || f.w < 16 || f.h < 16) return;
            const uint32_t w = f.w & ~1u, h = f.h & ~1u;
            if (wait_ && !wait_(f.pts_ms)) { dropped_++; return; }
            std::string merr;
            if (!ensure_mgvf(w, h, p_->matrix, p_->full, &merr)) {
                *err = merr;
                return;
            }
            uint8_t *dst = p_->mgvf.begin();
            if (p_->cfg.nv12) ytdec::copy_nv12(f.y, f.uv, f.pitch, w, h, dst);
            else ytdec::nv12_to_i420(f.y, f.uv, f.pitch, w, h, dst);
            p_->mgvf.commit();
            shown_++;
        }, &e, true, want_pic, pts_ms);
        if (!ok) {
            if (p_->cfg.mode == VideoMode::Auto && !p_->file_open) {
                /* HW decode failed on first access unit: fall back to SW */
                p_->dec->shutdown();
                p_->dec.reset();
                if (!init_sw(p_->par, err)) return false;
                return feed_sw(pkt, pts_ms, err);
            }
            *err = "MSDK: " + e;
            return false;
        }
        return err->empty();
    }

    return feed_sw(pkt, pts_ms, err);
}

bool VideoOut::feed_sw(const AVPacket *pkt, int64_t pts_ms, std::string *err) {
    if (!enabled_.load()) {
        /* Podcast mode: skip decode wait */
        return true;
    }
    AVPacket *cp = av_packet_clone(pkt);
    if (!cp) { *err = "av_packet_clone"; return false; }
    cp->pts = pts_ms;
    int rc = avcodec_send_packet(p_->ctx, cp);
    av_packet_free(&cp);
    if (rc < 0 && rc != AVERROR(EAGAIN)) {
        /* Skip damaged packets gracefully */
        return true;
    }

    while ((rc = avcodec_receive_frame(p_->ctx, p_->fr)) == 0) {
        const int64_t pts = p_->fr->pts == AV_NOPTS_VALUE ? pts_ms : p_->fr->pts;
        if (wait_ && !wait_(pts)) {
            dropped_++;
            av_frame_unref(p_->fr);
            continue;
        }
        const int sw = p_->fr->width, sh = p_->fr->height;
        if (sw < 16 || sh < 16) {
            av_frame_unref(p_->fr);
            continue;
        }
        /* In SW mode on Apollo Lake, cap to 1280x720 to maintain smooth playback */
        const uint32_t sw_max_w = std::min(p_->cfg.max_w, 1280u);
        const uint32_t sw_max_h = std::min(p_->cfg.max_h, 720u);
        uint32_t tw = 0, th = 0;
        compute_target_size(sw, sh, sw_max_w, sw_max_h, &tw, &th);

        const AVPixelFormat target_pix = p_->cfg.nv12 ? AV_PIX_FMT_NV12 : AV_PIX_FMT_YUV420P;
        if (p_->sws && (sw != p_->sw || sh != p_->sh || (AVPixelFormat)p_->fr->format != p_->sf ||
                        tw != p_->tw || th != p_->th)) {
            sws_freeContext(p_->sws);
            p_->sws = nullptr;
        }
        if (!p_->sws) {
            p_->sw = sw;
            p_->sh = sh;
            p_->sf = (AVPixelFormat)p_->fr->format;
            p_->tw = tw;
            p_->th = th;
            p_->sws = sws_getContext(sw, sh, p_->sf, (int)tw, (int)th, target_pix,
                                     SWS_FAST_BILINEAR, nullptr, nullptr, nullptr);
            if (!p_->sws) {
                *err = "sws_getContext failed";
                av_frame_unref(p_->fr);
                return false;
            }
        }

        uint32_t matrix = p_->matrix, full = p_->full;
        extract_colors(p_->par, p_->fr, th, &matrix, &full);
        if (!ensure_mgvf(tw, th, matrix, full, err)) {
            av_frame_unref(p_->fr);
            return false;
        }

        uint8_t *mgv_dst = p_->mgvf.begin();
        if (p_->cfg.nv12) {
            uint8_t *dst[2] = {mgv_dst, mgv_dst + (size_t)tw * th};
            int dls[2] = {(int)tw, (int)tw};
            sws_scale(p_->sws, p_->fr->data, p_->fr->linesize, 0, sh, dst, dls);
        } else {
            const size_t ys = (size_t)tw * th;
            uint8_t *dst[3] = {mgv_dst, mgv_dst + ys, mgv_dst + ys + ys / 4};
            int dls[3] = {(int)tw, (int)tw / 2, (int)tw / 2};
            sws_scale(p_->sws, p_->fr->data, p_->fr->linesize, 0, sh, dst, dls);
        }
        p_->mgvf.commit();
        shown_++;
        av_frame_unref(p_->fr);
    }
    return true;
}

void VideoOut::flush() {
    if (!p_ || !p_->dec || !hw_active_) return;
    p_->dec->flush([&](const woc::VideoFrame &f) {
        if (!enabled_.load() || !f.y || !f.uv || f.w < 16 || f.h < 16) return;
        const uint32_t w = f.w & ~1u, h = f.h & ~1u;
        if (wait_ && !wait_(f.pts_ms)) { dropped_++; return; }
        std::string err;
        if (!ensure_mgvf(w, h, p_->matrix, p_->full, &err)) return;
        uint8_t *dst = p_->mgvf.begin();
        if (p_->cfg.nv12) ytdec::copy_nv12(f.y, f.uv, f.pitch, w, h, dst);
        else ytdec::nv12_to_i420(f.y, f.uv, f.pitch, w, h, dst);
        p_->mgvf.commit();
        shown_++;
    });
}

void VideoOut::reset() {
    if (!p_) return;
    if (hw_active_ && p_->dec) {
        p_->dec->shutdown();
        return;
    }
    if (p_->ctx) avcodec_flush_buffers(p_->ctx);
}

void VideoOut::close_file() {
    if (!p_) return;
    if (p_->dec) p_->dec->shutdown();
    p_->mgvf.close();
    p_->file_open = false;
    if (!p_->cfg.frame_file.empty()) unlink(p_->cfg.frame_file.c_str());
    w_ = h_ = 0;
}

}  // namespace i78
