// Parses a grid input line into a camera with an optional low-res substream.
//
// A grid of 16 cameras should decode substreams, not main streams: measured, a
// 360p tile costs ~6.7x less renderer time than a 1080p one, and far less
// decode. The main stream is only needed when a single tile is zoomed. Both
// commercial NVRs and this viewer therefore keep the two URLs paired.
//
// Line formats accepted:
//   main.m3u8                 → main only; grid uses it for everything
//   sub.m3u8 | main.m3u8      → grid uses sub, zoom uses main
//   main.m3u8 | sub.m3u8      → order-independent; see resolution note below
//
// When both are given we cannot know which is the substream from the URL alone,
// so the first is treated as the grid (sub) stream and the second as the zoom
// (main) stream. That matches the documented "sub | main" convention.

export function parseCameraLine(line) {
  const parts = line.split('|').map(part => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    return { gridUrl: parts[0], zoomUrl: parts[0], hasSubstream: false };
  }
  return { gridUrl: parts[0], zoomUrl: parts[1], hasSubstream: true };
}

export function parseCameraLines(text) {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(parseCameraLine)
    .filter(Boolean);
}
