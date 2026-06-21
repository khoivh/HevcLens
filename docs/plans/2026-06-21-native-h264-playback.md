# Native H264 Playback Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Play H264 MP4 and H264 HLS with the browser media stack across modern browsers while retaining FFmpeg/WASM fallback.

**Architecture:** Add codec-aware routing and a native media player backed by HTML video and hls.js. MP4 H264 routes to HTML video after MP4Box probing; HLS uses hls.js/MSE, then direct native HLS, then the existing FFmpeg path.

**Tech Stack:** JavaScript ES modules, HTMLMediaElement, hls.js 1.6.16, MP4Box.js, Node.js test runner, FFmpeg/WASM fallback.

---

### Task 1: Add Playback Routing Helpers

**Files:**
- Create: `js/playback-routing.mjs`
- Create: `tests/playback-routing.test.mjs`

**Step 1: Write failing MP4 routing tests**

Test that `avc1`/`avc3` select `native`, `hvc1`/`hev1` select `ffmpeg`, and unknown codecs return `unsupported`.

**Step 2: Run the routing test and verify RED**

Run: `node tests/playback-routing.test.mjs`
Expected: FAIL because `js/playback-routing.mjs` does not exist.

**Step 3: Implement minimal MP4 routing**

Export `selectMp4PlaybackEngine(codec)` using anchored, case-insensitive codec-prefix checks.

**Step 4: Add failing HLS capability tests**

Test the priority `hls.js` when supported, direct native HLS when hls.js is unavailable, and `ffmpeg` otherwise.

**Step 5: Implement minimal HLS routing and verify GREEN**

Export `selectHlsPlaybackEngine({ hlsJsSupported, nativeHlsSupported })`, then run `node tests/playback-routing.test.mjs` and expect all tests to pass.

### Task 2: Add the Native Media Player

**Files:**
- Create: `js/native-media-player.mjs`
- Create: `tests/native-media-player.test.mjs`

**Step 1: Write failing direct-media lifecycle tests**

Use a small fake video element to verify source assignment, `play()`, ready resolution, seek via `currentTime`, pause, source clearing, and `load()` on cleanup.

**Step 2: Run the native player test and verify RED**

Run: `node tests/native-media-player.test.mjs`
Expected: FAIL because the player module does not exist.

**Step 3: Implement direct HTML video playback**

Implement `playDirect(url)`, `seek(seconds)`, and `stop()` with one-shot media listeners and deterministic cleanup.

**Step 4: Write failing hls.js lifecycle tests**

Use a fake hls.js class to verify media attachment, manifest loading, readiness, fatal-error rejection, and `destroy()` cleanup.

**Step 5: Implement hls.js playback and verify GREEN**

Implement `playHls(url, engine)` for `hlsjs` and `native`, then run `node tests/native-media-player.test.mjs` and expect all tests to pass.

### Task 3: Add Video UI and Output Switching

**Files:**
- Modify: `h265-camera-viewer.html`
- Modify: `js/ui.mjs`
- Modify: `tests/h265-viewer-architecture.test.js`

**Step 1: Add failing architecture assertions**

Assert that the page contains `#nativeVideo`, loads the local hls.js bundle, and that `ViewerUI` exposes output switching methods.

**Step 2: Run the architecture test and verify RED**

Run: `node tests/h265-viewer-architecture.test.js`
Expected: FAIL because the video element and hls.js script are absent.

**Step 3: Add the video element and styles**

Place `<video id="nativeVideo" playsinline controls>` beside the canvas, size both outputs consistently, and load `/static/hls/hls.min.js` before `main.mjs`.

**Step 4: Implement UI switching**

Add `showNativeOutput()` and `showCanvasOutput()` that toggle visibility without removing either element.

**Step 5: Run the architecture test and verify GREEN**

Run: `node tests/h265-viewer-architecture.test.js`
Expected: PASS.

### Task 4: Route Direct MP4 by Codec

**Files:**
- Modify: `js/mp4-source.mjs`
- Modify: `js/viewer-app.mjs`
- Modify: `js/main.mjs`
- Create or modify: `tests/mp4-source.test.mjs`

**Step 1: Write failing codec-probe tests**

Test that MP4Box metadata returns the video codec and that H264 is not rejected with the HEVC-only error.

**Step 2: Run the MP4 source test and verify RED**

Run: `node tests/mp4-source.test.mjs`
Expected: FAIL because the source only accepts HEVC tracks.

**Step 3: Separate metadata probing from FFmpeg production**

Expose a probe operation that identifies the first supported video track without starting sample extraction. Preserve the current HEVC production behavior.

**Step 4: Connect the native MP4 route**

Construct `NativeMediaPlayer` in `main.mjs`. In `ViewerApp`, probe MP4, route H264 to `playDirect()`, switch UI output, and delegate seek/stop to the active engine.

**Step 5: Verify focused MP4 tests GREEN**

Run: `node tests/mp4-source.test.mjs && node tests/native-media-player.test.mjs`
Expected: PASS.

### Task 5: Route HLS with Cross-Browser Fallback

**Files:**
- Modify: `js/viewer-app.mjs`
- Modify: `js/main.mjs`
- Modify: `tests/hls-source.test.mjs`
- Create or modify: `tests/viewer-app.test.mjs`

**Step 1: Write failing HLS route tests**

Test hls.js selection, direct-native selection, fallback to FFmpeg after startup failure, and the one-fallback-only guard.

**Step 2: Run the viewer tests and verify RED**

Run: `node tests/viewer-app.test.mjs`
Expected: FAIL because `ViewerApp` always creates `HlsSource`.

**Step 3: Implement native HLS orchestration**

Select the HLS engine from capabilities, start native playback, update status from media events, and switch output to video.

**Step 4: Implement FFmpeg fallback**

On a native startup failure, clean up the native player once, log the fallback, switch to canvas, and run the existing HLS producer/consumer path.

**Step 5: Verify focused HLS tests GREEN**

Run: `node tests/viewer-app.test.mjs && node tests/hls-source.test.mjs`
Expected: PASS.

### Task 6: Vendor hls.js and Document Support

**Files:**
- Create: `static/hls/hls.min.js`
- Create: `static/hls/LICENSE`
- Modify: `README.md`

**Step 1: Download the pinned distribution and license**

Fetch hls.js v1.6.16 from the official `video-dev/hls.js` release/unpkg package and store both files locally.

**Step 2: Verify local asset references**

Run: `rg -n "static/hls|1.6.16|H264|avc1|avc3" h265-camera-viewer.html README.md static/hls/LICENSE`
Expected: local script path, pinned version, license, and H264 behavior are documented.

**Step 3: Update README architecture and compatibility**

Document native H264 MP4, hls.js/native HLS routing, FFmpeg fallback, CORS/range requirements, and the modern-browser compatibility boundary.

### Task 7: Full Verification

**Files:**
- Verify all modified files

**Step 1: Run the complete suite**

Run: `node --test tests/*.test.js tests/*.test.mjs`
Expected: all test files pass with zero failures.

**Step 2: Check patch hygiene**

Run: `git diff --check && git status --short`
Expected: no whitespace errors; only intended source, test, documentation, and vendored hls.js files are modified or added.

**Step 3: Perform a browser smoke test**

Serve with `python3 serve_h265.py`, then verify one H264 MP4, one H264 HLS stream, and one HEVC source. Confirm engine logs, play, stop, MP4 seek, native output switching, and FFmpeg fallback.

No commits are included in this plan because the user has not requested commits.
