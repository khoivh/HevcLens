# Native H264 Playback Design

## Goal

Play H264 MP4 and H264 HLS through the browser media stack while preserving the existing FFmpeg/WASM path for HEVC and unsupported environments.

## Routing

- Probe direct MP4 metadata with MP4Box. Route `avc1` and `avc3` tracks to an HTML `<video>` element; keep `hvc1` and `hev1` on the current range-based FFmpeg decoder.
- Route HLS through hls.js when MSE is supported, because this gives Chrome, Edge, Firefox, and modern Safari an HTML media pipeline with native decoding.
- When hls.js is unavailable, use direct native HLS if the video element reports HLS support.
- When neither media route is available or playback fails before becoming ready, fall back to the current FFmpeg HLS pipeline.

## Components

- Add a video element beside the existing canvas and let `ViewerUI` switch the visible output.
- Add a native media player that owns the video element, hls.js instance, media events, stop, seek, and cleanup.
- Add focused routing helpers for MP4 codec selection and HLS capability selection.
- Vendor hls.js 1.6.16 under `static/hls/` so playback does not depend on a CDN.
- Keep the current FFmpeg decoder and WebGL renderer unchanged except for orchestration labels and fallback handling.

## Data Flow

For MP4, the application probes enough metadata to identify the video codec. H264 is assigned to the video element and the browser performs HTTP range loading, seek, decode, and rendering. HEVC continues through MP4Box sample extraction, FFmpeg/WASM, and WebGL.

For HLS, the native media player first uses hls.js where supported. hls.js handles playlist loading and MSE feeding while the browser decodes H264. If MSE is unavailable, the playlist URL is assigned directly to the video element. A startup failure falls back once to the current fMP4 HLS FFmpeg path.

## Error Handling

- Report the selected playback engine in logs and status text.
- Convert fatal hls.js and media element errors into actionable messages.
- Destroy hls.js, pause the video, clear its source, and remove listeners on stop, source changes, and fallback.
- Avoid fallback loops by allowing only one native-to-FFmpeg transition per load request.

## Testing

- Unit-test MP4 codec routing for `avc1`, `avc3`, `hvc1`, `hev1`, and unsupported tracks.
- Unit-test HLS engine selection for MSE/hls.js, direct native HLS, and FFmpeg fallback.
- Unit-test native player lifecycle, seek, stop, hls.js fatal errors, and media readiness.
- Keep all existing decoder, source, renderer, and architecture tests green.

## Compatibility Boundary

This targets modern browsers. hls.js requires MSE with MP4 support; direct native HLS covers platforms such as Safari. FFmpeg/WASM remains the final path for the existing fragmented-MP4 HLS format when browser media APIs cannot play it.
