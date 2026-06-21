export const VIEWER_CONFIG = Object.freeze({
  targetFps: 25,
  maxQueueSegments: 1,
  mp4RangeBytes: 8 * 1024 * 1024,
  mp4SegmentSeconds: 2,
  maxFfmpegGops: 100,
  ffmpegCorePath: '/static/ffmpeg-st/',
  mp4boxModuleUrl: '/static/mp4box/mp4box.all.js?v=2.3.0',
});
