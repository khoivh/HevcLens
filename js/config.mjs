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

export const VIEWER_CONFIG = Object.freeze({
  targetFps: 25,
  maxQueueSegments: 1,
  mp4RangeBytes: 8 * 1024 * 1024,
  mp4SegmentSeconds: 2,
  maxFfmpegGops: 100,
  hlsPlaylistReadyRetries: 20,
  hlsPlaylistReadyRetryDelayMs: 300,
  hlsPlaylistReadyMinSegments: 2,
  hlsConfig: HLS_CONFIG,
  ffmpegCorePath: '/static/ffmpeg-st/',
  mp4boxModuleUrl: '/static/mp4box/mp4box.all.js?v=2.3.0',
});

export const GRID_CONFIG = Object.freeze({
  ...VIEWER_CONFIG,
  // Keep the grid playback cadence identical to the known-good single viewer.
  targetFps: VIEWER_CONFIG.targetFps,
  maxQueueSegments: VIEWER_CONFIG.maxQueueSegments,
  // H264 HLS should keep browser/hardware decode to avoid heavy WASM CPU/RAM,
  // then paint frames into the grid canvas. HEVC will fail the browser path and
  // fall back to FFmpeg/canvas.
  hlsEngine: 'auto',
  nativeRenderMode: 'canvas',
  hlsFfmpegFallback: 'codec-error',
});
