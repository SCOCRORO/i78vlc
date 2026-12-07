# Builds idrive78-player-engine inside ubuntu:18.04 (glibc 2.27, matching BMW MGU21 ID7/ID8).
SRC     ?= .
OUT     ?= build/out
FFMPEG  ?= build/ffmpeg
CXX     = g++
CC      = gcc
CXXFLAGS = -std=c++14 -O2 -g0 -Wall -Wno-missing-field-initializers -DNDEBUG \
           -I$(SRC)/src -I$(SRC)/msdk -I$(SRC)/msdk/abi/include -I$(FFMPEG)/include
LDFLAGS  = -Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2 -static-libstdc++ -static-libgcc
FFLIBS   = $(FFMPEG)/lib/libavformat.a $(FFMPEG)/lib/libavcodec.a $(FFMPEG)/lib/libswresample.a \
           $(FFMPEG)/lib/libswscale.a $(FFMPEG)/lib/libavutil.a

OBJS = $(OUT)/player_main.o $(OUT)/video_out.o $(OUT)/audio_out.o \
       $(OUT)/decoder_msdk.o $(OUT)/nal_reader.o $(OUT)/mgvf.o
STUBS = $(OUT)/stub/libmfxhw64.so $(OUT)/stub/libva.so.1 $(OUT)/stub/libva-drm.so.1

all: $(OUT)/idrive78-player-engine

$(OUT)/idrive78-player-engine: $(OBJS) $(STUBS) $(FFLIBS)
	$(CXX) -o $@ $(OBJS) $(STUBS) $(FFLIBS) $(LDFLAGS) \
	    -Wl,-Bstatic -lssl -lcrypto -lz -Wl,-Bdynamic -lpthread -ldl -lm
	strip $@

$(OUT)/%.o: $(SRC)/src/%.cpp
	@mkdir -p $(@D)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(OUT)/%.o: $(SRC)/msdk/%.cpp
	@mkdir -p $(@D)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(OUT)/stub/libmfxhw64.so: $(SRC)/msdk/abi/libmfx.symbols $(SRC)/msdk/tools/ramses_abi.py
	@mkdir -p $(@D)
	python3 $(SRC)/msdk/tools/ramses_abi.py stub-source $< > $(@D)/mfx_stub.c
	$(CC) -shared -Wl,-soname,libmfxhw64.so -o $@ $(@D)/mfx_stub.c

$(OUT)/stub/libva.so.1: $(SRC)/msdk/abi/libva.symbols $(SRC)/msdk/tools/ramses_abi.py
	@mkdir -p $(@D)
	python3 $(SRC)/msdk/tools/ramses_abi.py stub-source $< > $(@D)/va_stub.c
	$(CC) -shared -Wl,-soname,libva.so.1 -o $@ $(@D)/va_stub.c

$(OUT)/stub/libva-drm.so.1: $(SRC)/msdk/abi/libva-drm.symbols $(SRC)/msdk/tools/ramses_abi.py
	@mkdir -p $(@D)
	python3 $(SRC)/msdk/tools/ramses_abi.py stub-source $< > $(@D)/va_drm_stub.c
	$(CC) -shared -Wl,-soname,libva-drm.so.1 -o $@ $(@D)/va_drm_stub.c

clean:
	rm -rf $(OUT)

.PHONY: all clean
