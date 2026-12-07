// SPDX-License-Identifier: GPL-3.0-or-later
// Derived from JustAnotherPU/moonride (GPL-3.0-or-later), native/mgu-moonlight/src/mgvf.h, commit a834a14.
// Extended with MGU_VIDEO_NV12 (format=1) and dynamic matrix/range per scoc-store/native/mgu-render/src/proto.h.
#ifndef IDRIVE78_MGVF_H
#define IDRIVE78_MGVF_H

#include <stddef.h>
#include <stdint.h>
#include <string>

namespace ytdec {

enum class MgvfFormat : uint32_t {
    I420 = 0,
    NV12 = 1,
};

struct MgvfHead {
    uint32_t magic, version, w, h, seq, slot, nslot, matrix, full, format, pad[6];
};
static_assert(sizeof(MgvfHead) == 64, "MGVF header is 64 bytes");

const uint32_t kMgvfMagic = 0x4656474du;   /* "MGVF" */
const size_t kMgvfAppLimit = 12u << 20;    /* renderer: w*h*3 bytes per video, 12 MiB per app */

class Mgvf {
public:
    ~Mgvf() { close(); }

    bool open(const char *path, uint32_t w, uint32_t h, int nslot,
              MgvfFormat fmt, uint32_t matrix, uint32_t full,
              std::string *err, std::string *warn);
    void set_colors(uint32_t matrix, uint32_t full);
    uint8_t *begin();
    void commit();
    void close();

    uint32_t seq() const { return head_ ? head_->seq : 0; }
    uint32_t w() const { return w_; }
    uint32_t h() const { return h_; }
    MgvfFormat format() const { return fmt_; }
    size_t frame_size() const { return (size_t)w_ * h_ * 3 / 2; }

private:
    MgvfHead *head_ = nullptr;
    size_t len_ = 0;
    uint32_t w_ = 0, h_ = 0;
    MgvfFormat fmt_ = MgvfFormat::I420;
};

/* w x h NV12 (Y, then UV interleaved; both planes `pitch` bytes a row) to dense I420 at dst. */
void nv12_to_i420(const uint8_t *y, const uint8_t *uv, size_t pitch, uint32_t w, uint32_t h, uint8_t *dst);

/* w x h NV12 (Y, then UV interleaved; both planes `pitch` bytes a row) to dense NV12 at dst. */
void copy_nv12(const uint8_t *y, const uint8_t *uv, size_t pitch, uint32_t w, uint32_t h, uint8_t *dst);

}  // namespace ytdec

#endif
