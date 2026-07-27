#include <stdint.h>
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavutil/pixdesc.h>

typedef struct StreamDecoder {
  AVCodecContext* context;
  AVFrame* frame;
  AVPacket* packet;
  int has_frame;
} StreamDecoder;

StreamDecoder* stream_decoder_create(int threads) {
  const AVCodec* codec = avcodec_find_decoder(AV_CODEC_ID_HEVC);
  if (!codec) return NULL;
  StreamDecoder* decoder = av_mallocz(sizeof(*decoder));
  if (!decoder) return NULL;
  decoder->context = avcodec_alloc_context3(codec);
  decoder->frame = av_frame_alloc();
  decoder->packet = av_packet_alloc();
  if (!decoder->context || !decoder->frame || !decoder->packet) goto fail;
  decoder->context->thread_count = threads;
  decoder->context->thread_type = FF_THREAD_FRAME | FF_THREAD_SLICE;
  decoder->context->flags |= AV_CODEC_FLAG_LOW_DELAY;
  if (avcodec_open2(decoder->context, codec, NULL) < 0) goto fail;
  return decoder;

fail:
  if (decoder->packet) av_packet_free(&decoder->packet);
  if (decoder->frame) av_frame_free(&decoder->frame);
  if (decoder->context) avcodec_free_context(&decoder->context);
  av_free(decoder);
  return NULL;
}

void stream_decoder_destroy(StreamDecoder* decoder) {
  if (!decoder) return;
  av_packet_free(&decoder->packet);
  av_frame_free(&decoder->frame);
  avcodec_free_context(&decoder->context);
  av_free(decoder);
}

void stream_decoder_reset(StreamDecoder* decoder) {
  if (!decoder) return;
  avcodec_flush_buffers(decoder->context);
  av_frame_unref(decoder->frame);
  av_packet_unref(decoder->packet);
  decoder->has_frame = 0;
}

int stream_decoder_push(
    StreamDecoder* decoder,
    const uint8_t* data,
    int length,
    int pts) {
  if (!decoder || !data || length <= 0) return AVERROR(EINVAL);
  av_packet_unref(decoder->packet);
  if (av_new_packet(decoder->packet, length) < 0) return AVERROR(ENOMEM);
  memcpy(decoder->packet->data, data, length);
  decoder->packet->pts = pts;
  decoder->packet->dts = pts;
  return avcodec_send_packet(decoder->context, decoder->packet);
}

int stream_decoder_decode_next(StreamDecoder* decoder) {
  if (!decoder || decoder->has_frame) return AVERROR(EINVAL);
  int result = avcodec_receive_frame(decoder->context, decoder->frame);
  if (result == AVERROR(EAGAIN) || result == AVERROR_EOF) return 0;
  if (result < 0) return result;
  decoder->has_frame = 1;
  return 1;
}

uintptr_t stream_decoder_plane(StreamDecoder* decoder, int channel) {
  return decoder && decoder->has_frame
    ? (uintptr_t)decoder->frame->data[channel]
    : 0;
}

int stream_decoder_stride(StreamDecoder* decoder, int channel) {
  return decoder && decoder->has_frame
    ? decoder->frame->linesize[channel]
    : 0;
}

int stream_decoder_width(StreamDecoder* decoder, int channel) {
  if (!decoder || !decoder->has_frame) return 0;
  if (channel == 0) return decoder->frame->width;
  const AVPixFmtDescriptor* description =
    av_pix_fmt_desc_get(decoder->frame->format);
  return AV_CEIL_RSHIFT(decoder->frame->width, description->log2_chroma_w);
}

int stream_decoder_height(StreamDecoder* decoder, int channel) {
  if (!decoder || !decoder->has_frame) return 0;
  if (channel == 0) return decoder->frame->height;
  const AVPixFmtDescriptor* description =
    av_pix_fmt_desc_get(decoder->frame->format);
  return AV_CEIL_RSHIFT(decoder->frame->height, description->log2_chroma_h);
}

int stream_decoder_bit_depth(StreamDecoder* decoder, int channel) {
  if (!decoder || !decoder->has_frame) return 0;
  const AVPixFmtDescriptor* description =
    av_pix_fmt_desc_get(decoder->frame->format);
  return description->comp[channel == 0 ? 0 : 1].depth;
}

void stream_decoder_release(StreamDecoder* decoder) {
  if (!decoder || !decoder->has_frame) return;
  av_frame_unref(decoder->frame);
  decoder->has_frame = 0;
}
