# HevcLens

**HevcLens** is a browser video viewer for H264/AVC and HEVC/H.265 Media-over-QUIC, WebRTC, HLS, or direct MP4 sources. H264 uses the browser media stack for hardware-accelerated playback when available. Both the single-camera and grid viewers send HEVC to persistent libavcodec WebAssembly decoders—no `ffmpeg.exec()` or `ffmpeg-core.wasm` runtime is required.

> Browsers do not need native HEVC playback support. HevcLens demuxes containers with JavaScript/MP4Box, decodes HEVC with an eight-thread libavcodec WASM build without SIMD, and renders YUV planes with WebGL.

## Features

- Plays live **HLS with fragmented MP4 (fMP4)** segments.
- Plays MediaMTX WebRTC streams through its WHEP endpoint with URL credentials.
- Plays H264 HLS through hls.js/MSE or native HLS, with libavcodec fallback for HEVC fMP4.
- Opens direct H264 MP4 tracks (`avc1`, `avc3`) with native `<video>` playback.
- Opens direct HEVC MP4 tracks (`hvc1`, `hev1`) through bounded HTTP Range requests, MP4Box, and libavcodec streaming.
- Seeks direct MP4 files by absolute time and resumes from the preceding random-access point (RAP).
- Decodes at the source resolution and targets **25 FPS**.
- Renders YUV420p directly with WebGL shaders, avoiding a full JavaScript RGBA conversion.
- Applies packet backpressure and keeps a short presentation jitter queue for
  smooth, lossless live playback during transient decode/render bursts.
- Runs without a build step or server-side media processing.

## Supported Inputs

### Media-over-QUIC (MediaMTX)

Paste the HTTPS MediaMTX MoQ reader-page URL into either the single viewer or
one URL line in the grid viewer:

```text
https://user:password@host:8892/camera/
```

HevcLens connects to the page's `fingerprint` and `moq` endpoints using
WebTransport with protocol `moqt-18`, subscribes to the MediaMTX catalog, and
accepts `avc3` or `hev1` video tracks. H264 access units are decoded with
WebCodecs. HEVC access units are converted from AVCC to Annex-B and fed
immediately to a persistent, eight-thread FFmpeg `libavcodec` WASM context through
`avcodec_send_packet()` / `avcodec_receive_frame()`. Decoded planes are rendered
inside the worker through OffscreenCanvas/WebGL2, so playback does not wait for
a complete GOP. Decoder and renderer run in separate workers so decode bursts do
not block the presentation clock.

MoQ playback currently requires a Chromium-family browser with WebTransport and
WebCodecs. The MediaMTX server must allow the viewer origin to fetch the
fingerprint when the viewer is hosted on a different origin.

### WebRTC (MediaMTX/WHEP)

Paste either a MediaMTX stream-page URL or its WHEP endpoint:

```text
http://user:password@host:8889/camera/
http://user:password@host:8889/camera/whep
```

The viewer changes a page URL to `/whep`, sends credentials with HTTP Basic
authentication, negotiates WebRTC, and attaches the received track to the native
`<video>` element. If a password contains `@`, percent-encoding it as `%40` is
recommended, for example `password%40X`.

H264 WebRTC uses the browser's native decoder. H265 WebRTC also requires native
H265 WebRTC support in the browser/OS. Unlike MP4 and HLS, an unsupported WebRTC
codec cannot be handed to libavcodec after negotiation: the browser rejects the
codec while creating the peer connection, before JavaScript can access its media
payload.

### HLS

HevcLens supports H264 playlists through hls.js/MSE or native browser HLS. If those routes are unavailable or fail during startup, MP4Box extracts HEVC access units from fragmented-MP4 playlists for libavcodec:

- `index.m3u8` master or media playlist
- `#EXT-X-MAP` initialization segment
- fMP4 media segments
- HEVC/H.265 video for the libavcodec fallback

MPEG-TS HLS is not supported by the current pipeline.

### Direct MP4

Direct MP4 playback expects:

- An `.mp4` URL reachable by the browser
- An H264 track identified as `avc1`/`avc3`, or an HEVC track identified as `hvc1`/`hev1`
- HTTP `HEAD` support with a valid `Content-Length`
- HTTP byte-range support returning `206 Partial Content`
- A fast-start MP4 layout (`moov` metadata near the beginning) for quick startup

## Technology Stack

| Technology | Purpose |
| --- | --- |
| JavaScript ES modules | Application structure and playback orchestration |
| hls.js 1.6.16 | Cross-browser H264 HLS playback through MSE and native decoding |
| HTML `<video>` | Native H264 MP4 playback, audio, buffering, and seeking |
| FFmpeg 5.1.4 libavcodec WASM | Incremental HEVC decoding for MoQ, HLS fMP4, and MP4 |
| MP4Box.js 2.3.0 | Incremental MP4 parsing, HEVC sample extraction, and RAP seeking |
| WebAssembly | Runs the FFmpeg decoder inside the browser |
| WebGL | Uploads Y, U, and V planes and converts YUV to RGB in a fragment shader |
| Python `http.server` | Development server with the required MIME types and isolation headers |
| Node.js test runner | Dependency-free unit and architecture tests |

## How It Works

HevcLens selects a native browser path for H264 and MP4Box/libavcodec/WebGL for HEVC.

### Native H264 Pipeline

```text
H264 MP4 → HTML video → browser demux/decode/render

H264 HLS → hls.js + MSE (or native HLS) → HTML video
```

This path lets the browser use platform decoders and hardware acceleration where available. Direct MP4 seeking and HLS buffering are handled by the media element.

### HLS fMP4 Pipeline

```text
Master/media playlist
        ↓
Resolve media playlist
        ↓
Fetch EXT-X-MAP init segment + newest fMP4 segment
        ↓
MP4Box extracts length-prefixed HEVC access units
        ↓
Persistent libavcodec: HEVC → YUV planes
        ↓
Bounded presentation queue
        ↓
WebGL Y/U/V textures → RGB canvas
```

For live playback, old playlist entries are ignored on startup. If multiple new segments arrive while decoding, HevcLens keeps the newest segment and drops stale queued work to reduce latency.

### Direct MP4 Pipeline

```text
MP4 URL
   ↓
1-byte Range probe → Content-Length
   ↓
8 MiB HTTP Range requests
   ↓
MP4Box incremental parsing
   ↓
Extract hvc1/hev1 samples incrementally
   ↓
Length-prefixed HEVC → Annex-B
   ↓
Persistent libavcodec → YUV planes
   ↓
WebGL Y/U/V textures → RGB canvas
```

Seeking recreates the MP4 parser, asks MP4Box for the nearest RAP at or before the requested time, and resumes Range fetching from the returned byte offset.

### Memory Management

HEVC is decoded one access unit at a time. The decoder applies bounded
backpressure to its producer, the presentation worker absorbs short timing
bursts without discarding decoded frames, and returned YUV buffers are reused
instead of accumulating raw GOP output or temporary MEMFS files.
4. Retries one MP4 GOP after `out of memory` or `memory access out of bounds` failures.

## Quick Start

### Requirements

- Python 3
- A modern browser with WebAssembly, ES modules, and WebGL support
- Node.js 18 or newer only if you want to run the tests

### Run the Viewer

Clone the repository and start the included server:

```bash
git clone https://github.com/<your-user>/hevclens.git
cd hevclens
python3 serve_h265.py
```

Open:

```text
http://localhost:8765/h265-camera-viewer.html
```

Paste a MediaMTX MoQ/WebRTC URL, an HLS `.m3u8` URL, or a direct `.mp4` URL into the input field, then select **Tải luồng**.

For direct MP4 playback, enter an absolute number of seconds and select **Seek MP4** to restart playback from the nearest preceding RAP.

## Media Server Requirements

### Cross-Origin Requests

If the HLS or MP4 source is hosted on another origin, that server must allow browser access. A typical response includes:

```http
Access-Control-Allow-Origin: *
```

Use a specific origin instead of `*` when credentials are required.

### MP4 Range Requests

The MP4 server must support:

```http
Accept-Ranges: bytes
Content-Length: <file-size>
```

Range requests must return:

```http
HTTP/1.1 206 Partial Content
Content-Range: bytes <start>-<end>/<file-size>
```

### Viewer Host Headers

The included Python server sends:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Access-Control-Allow-Origin: *
```

It also serves `.wasm` as `application/wasm` and `.mjs` as `text/javascript`.

When deploying with Nginx, Caddy, or another HTTP server, configure equivalent MIME types and headers.

## Configuration

Playback constants and asset locations are centralized in [`js/config.mjs`](js/config.mjs):

| Option | Default | Description |
| --- | ---: | --- |
| `targetFps` | `25` | Target render/decode frame rate |
| `maxQueueSegments` | `1` | Maximum decoded segments waiting to render |
| `mp4RangeBytes` | `1 * 1024 * 1024` | Size of each direct MP4 Range request |
| `mp4SegmentSeconds` | `1` | Sample-group duration used for MP4 extraction |
| `webRtcConnectTimeoutMs` | `10000` | Time allowed for the first WebRTC video track |
| `mp4boxModuleUrl` | `/static/mp4box/mp4box.all.js?v=2.3.0` | MP4Box module location |

## Project Structure

```text
hevclens/
├── h265-camera-viewer.html     # Viewer markup and styles
├── h265-viewer-utils.js        # HEVC, MP4, error, and decode helpers
├── h265-yuv-webgl.js           # YUV420p WebGL renderer
├── serve_h265.py               # Local development server
├── js/
│   ├── config.mjs              # Playback and asset configuration
│   ├── hls-source.mjs          # HLS parsing and live segment producer
│   ├── main.mjs                # Browser dependency wiring and boot
│   ├── mp4-source.mjs          # MP4 Range, MP4Box, and seek pipeline
│   ├── native-media-player.mjs # HTML video and hls.js lifecycle
│   ├── playback-routing.mjs    # Codec and capability routing
│   ├── streaming-hevc-decoder.mjs # Incremental libavcodec worker client
│   ├── webrtc-player.mjs       # MediaMTX WHEP signaling and native playback
│   ├── ui.mjs                  # DOM, status, controls, and logging
│   └── viewer-app.mjs          # Playback state and source orchestration
├── static/
│   ├── hevc-stream/            # Decode/render worker adapters
│   ├── libavcodec/             # Incremental HEVC decoder and WASM
│   ├── libavcodec-grid/        # One-thread, 64 MiB-heap grid decoder build
│   ├── hls/                    # hls.js 1.6.16 and its license
│   └── mp4box/                 # MP4Box.js and its license
├── tests/                      # Unit and architecture tests
└── docs/plans/                 # Design and implementation notes
```

## Testing

The test suite uses Node.js's built-in test runner and requires no dependency installation:

```bash
node --test tests/*.test.js tests/*.test.mjs
```

The tests cover:

- HLS master/media playlist parsing
- Native MP4/HLS routing and lifecycle cleanup
- hls.js fatal-error fallback to libavcodec
- Gap segment handling
- HEVC length-prefixed sample conversion to Annex-B
- Incremental libavcodec backpressure and reset behavior
- MP4/seek architecture contracts
- YUV420p frame sizing and WebGL shader behavior
- Browser module and asset wiring

## Performance Notes

- H264 native playback normally uses substantially less CPU and memory than software WASM.
- HEVC fallback decoding is performed in software and can consume significant CPU.
- The libavcodec WASM module is approximately 1.1 MiB and may take time to compile on first use.
- 1080p decoding at 25 FPS depends heavily on the client CPU, stream bitrate, GOP size, and browser.
- Direct MP4 Range requests reduce initial download size but do not eliminate the cost of software decoding.

## Current Limitations

- Audio is available on the native H264 path; the libavcodec/WebGL path remains video-only.
- HLS input must use fragmented MP4, not MPEG-TS.
- HEVC fallback is decoded in software; hardware acceleration depends on the browser native path.
- Playback controls are intentionally minimal.
- MP4 seeking restarts from a RAP and is not frame-accurate.
- The viewer does not currently expose duration, timeline progress, playback speed, or pause/resume controls.
- Mobile performance varies substantially by device and browser.

## Troubleshooting

### `Failed to fetch`

Check that:

- The media URL is reachable from the browser, not only from the server host.
- The media server returns valid CORS headers.
- An HTTPS page is not requesting an HTTP media URL.
- Firewalls or private network policies are not blocking the camera address.

### `Nginx must return HTTP 206`

The direct MP4 endpoint does not support byte ranges. Enable Range requests and verify the response includes `Content-Range`.

### `memory access out of bounds`

Stop and reopen the stream to reset its libavcodec context. If the error repeats, reduce the source resolution, frame rate, bitrate, or GOP size.

### The viewer loads but no frame appears

Confirm that:

- The MP4 video track is `avc1`, `avc3`, `hvc1`, or `hev1`.
- HLS uses `#EXT-X-MAP` and fMP4 media segments.
- The browser supports WebGL and WebAssembly.
- The libavcodec and MP4Box assets are available under `/static/`.

### MP4 seek returns to the first frame

Verify that the MP4 file contains valid sync samples and that the server honors the byte offset requested after `mp4box.seek()`.

## Roadmap Ideas

- Audio decode and A/V synchronization
- Timeline and playback controls
- Pause, resume, and playback speed
- WebCodecs HEVC path when browser support is available
- Adaptive frame dropping based on decode performance
- Configurable decoder concurrency and Range sizes through the UI
- Automated browser integration tests

## Contributing

Issues and pull requests are welcome. When changing playback behavior:

1. Keep HLS and direct MP4 support working.
2. Add or update focused tests.
3. Run the complete test suite.
4. Document new configuration and server requirements.

## License

This repository does not currently declare a project-level license. Add a root `LICENSE` file before publishing or accepting external contributions.

Vendored dependencies retain their own licenses. See [`static/mp4box/LICENSE`](static/mp4box/LICENSE), [`static/hls/LICENSE`](static/hls/LICENSE), and [`static/libavcodec/LICENSE`](static/libavcodec/LICENSE). Review the applicable FFmpeg/libavcodec, codec, and WebAssembly build licenses before redistribution.
