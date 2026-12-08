// SPDX-License-Identifier: GPL-3.0-or-later
#ifndef IDRIVE78_AUDIO_OUT_H
#define IDRIVE78_AUDIO_OUT_H

#include <string>

extern "C" {
#include <libavcodec/avcodec.h>
}

namespace i78 {

class AudioOut {
public:
    ~AudioOut();

    bool start(const AVCodecParameters *par, double gain_db, bool even, double volume, std::string *err);
    bool switch_stream(const AVCodecParameters *par, std::string *err);
    bool feed(const AVPacket *pkt, std::string *err);
    void flush();
    void close();

    void set_gain_db(double db);
    void set_even(bool on);
    void set_volume(double v);

    double gain_db() const;
    bool even() const;
    unsigned long long samples() const;
    unsigned long long packets() const;
    unsigned long long late_drops() const;
    unsigned long long full_drops() const;
    unsigned long long limited_samples() const;
    unsigned long long errors() const;
    unsigned long long xruns() const;
    int fill_ms() const;
    int compensation() const;
    int open_state() const;
    const std::string &device() const;

private:
    struct Impl;
    Impl *p_ = nullptr;
};

}  // namespace i78

#endif
