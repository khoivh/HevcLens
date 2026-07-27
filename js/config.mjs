const HLS_CONFIG = Object.freeze({
  enableWorker: true,
  lowLatencyMode: false,
  backBufferLength: 5,
  maxBufferLength: 30,
  maxMaxBufferLength: 60,
  liveSyncDurationCount: 3,
  manifestLoadingMaxRetry: 6,
  manifestLoadingRetryDelay: 500,
  levelLoadingMaxRetry: 6,
  levelLoadingRetryDelay: 500,
  fragLoadingMaxRetry: 6,
  fragLoadingRetryDelay: 500,
  startupNetworkRetries: 3,
  startupMediaRetries: 1,
  startupRetryDelayMs: 300,
});

const GRID_HLS_CONFIG = Object.freeze({
  ...HLS_CONFIG,
  // Sixteen independent MSE buffers at the viewer defaults consume enough
  // memory and GPU upload bandwidth to starve video presentation. A live grid
  // only needs a short window near the edge.
  backBufferLength: 0,
  maxBufferLength: 4,
  maxMaxBufferLength: 8,
  maxBufferSize: 8 * 1024 * 1024,
  liveSyncDurationCount: 2,
  // When a master playlist offers renditions, do not decode pixels that cannot
  // be displayed inside a grid cell.
  capLevelToPlayerSize: true,
  ignoreDevicePixelRatio: true,
});

export const VIEWER_CONFIG = Object.freeze({
  targetFps: 25,
  webRtcConnectTimeoutMs: 10000,
  maxQueueSegments: 1,
  // Smaller ranges reach the first decodable GOP with far fewer bytes: the moov
  // is small (parses in ~20ms) and mp4box jumps the fetch cursor to the seek
  // RAP, so we no longer drag 8 MB blocks up to a distant seek point. Measured:
  // 8 MB range meant ~1.7s just to fetch the first block before playback.
  mp4RangeBytes: 1 * 1024 * 1024,
  mp4SegmentSeconds: 1,
  hlsPlaylistReadyRetries: 20,
  hlsPlaylistReadyRetryDelayMs: 300,
  // Start decoding as soon as one full segment (a complete GOP) is available.
  // Waiting for two segments added a segment-duration of latency to live open
  // for no correctness benefit — libavcodec consumes samples incrementally.
  hlsPlaylistReadyMinSegments: 1,
  hlsNativeFirstFrameTimeoutMs: 5000,
  hlsConfig: HLS_CONFIG,
  mp4boxModuleUrl: '/static/mp4box/mp4box.all.js?v=2.3.0',
});

export const GRID_CONFIG = Object.freeze({
  ...VIEWER_CONFIG,
  hlsConfig: GRID_HLS_CONFIG,
  // Keep the grid playback cadence identical to the known-good single viewer.
  targetFps: VIEWER_CONFIG.targetFps,
  maxQueueSegments: VIEWER_CONFIG.maxQueueSegments,
  // H264 HLS should keep browser/hardware decode to avoid heavy WASM CPU/RAM,
  // then paint frames into the grid canvas. HEVC will fail the browser path and
  // fall back to FFmpeg/canvas.
  hlsEngine: 'auto',
  // Let the compositor present H264 directly. Copying every native frame into
  // a 2D canvas costs a full-frame read/draw and caused visible FPS drops.
  nativeRenderMode: 'video',
  startStaggerMs: 80,
  hlsLibavcodecFallback: 'codec-error',
});
