#!/usr/bin/env bash
set -euo pipefail

source_dir=${1:?usage: build-libavcodec-wasm.sh /path/to/FFmpeg}
repo_dir=$(cd "$(dirname "$0")/.." && pwd)
build_dir=/tmp/libavcodec-wasm-build
output_dir=${LIBAVCODEC_OUTPUT_DIR:-"$repo_dir/static/libavcodec"}
pthread_pool_size=${LIBAVCODEC_PTHREAD_POOL_SIZE:-8}
initial_memory=${LIBAVCODEC_INITIAL_MEMORY:-536870912}

rm -rf "$build_dir"
mkdir -p "$build_dir" "$output_dir"
cd "$build_dir"

"$source_dir/configure" \
  --cc=emcc \
  --cxx=em++ \
  --ar=emar \
  --ranlib=emranlib \
  --nm=emnm \
  --target-os=none \
  --arch=x86_32 \
  --enable-cross-compile \
  --disable-x86asm \
  --disable-inline-asm \
  --disable-programs \
  --disable-doc \
  --disable-debug \
  --disable-everything \
  --disable-autodetect \
  --disable-avdevice \
  --disable-avformat \
  --disable-swresample \
  --disable-swscale \
  --disable-postproc \
  --disable-network \
  --enable-avcodec \
  --enable-avutil \
  --enable-decoder=hevc \
  --enable-pthreads \
  --extra-cflags="-O3 -pthread -msimd128" \
  --extra-cxxflags="-O3 -pthread -msimd128"

emmake make -j"${LIBAVCODEC_BUILD_JOBS:-4}" \
  libavcodec/libavcodec.a libavutil/libavutil.a

emcc "$repo_dir/tools/libavcodec-wasm-wrapper.c" \
  "$build_dir/libavcodec/libavcodec.a" \
  "$build_dir/libavutil/libavutil.a" \
  -I"$source_dir" \
  -I"$build_dir" \
  -O3 \
  -pthread \
  -msimd128 \
  -sUSE_PTHREADS=1 \
  -sPTHREAD_POOL_SIZE="$pthread_pool_size" \
  -sALLOW_MEMORY_GROWTH=0 \
  -sINITIAL_MEMORY="$initial_memory" \
  -sMODULARIZE=1 \
  -sEXPORT_NAME=createLibavcodecModule \
  -sENVIRONMENT=worker \
  -sEXPORTED_FUNCTIONS='["_malloc","_free","_stream_decoder_create","_stream_decoder_destroy","_stream_decoder_reset","_stream_decoder_push","_stream_decoder_decode_next","_stream_decoder_plane","_stream_decoder_stride","_stream_decoder_width","_stream_decoder_height","_stream_decoder_bit_depth","_stream_decoder_release"]' \
  -sEXPORTED_RUNTIME_METHODS='["cwrap","HEAPU8","HEAPU16"]' \
  -o "$output_dir/libavcodec.js"

# Emscripten emits the pool size as a constant. Make it configurable so the
# single viewer can use eight threads while each grid tile uses one.
sed -i \
  "s/var pthreadPoolSize=$pthread_pool_size;/var pthreadPoolSize=Module[\"pthreadPoolSize\"]||$pthread_pool_size;/" \
  "$output_dir/libavcodec.js"

cp "$source_dir/COPYING.LGPLv2.1" "$output_dir/LICENSE"
