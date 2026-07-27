export class ViewerUI {
  constructor(document) {
    this.document = document;
    this.canvas = document.getElementById('canvas');
    this.moqCanvas = document.getElementById('moqCanvas');
    this.streamCanvas = document.getElementById('streamCanvas');
    this.nativeVideo = document.getElementById('nativeVideo');
    this.urlInput = document.getElementById('urlInput');
    this.loadButton = document.getElementById('loadBtn');
    this.playPauseButton = document.getElementById('playPauseBtn');
    this.stopButton = document.getElementById('stopBtn');
    this.seekInput = document.getElementById('seekInput');
    this.seekButton = document.getElementById('seekBtn');
    this.statusDot = document.getElementById('dot');
    this.statusText = document.getElementById('statusText');
    this.logLines = document.getElementById('logLines');
    this.wasmBadge = document.getElementById('wasmBadge');
    this.overlay = document.getElementById('overlay');
    this.overlayText = document.getElementById('overlayText');
  }

  log(message, level = 'info') {
    const line = this.document.createElement('div');
    const timestamp = new Date().toLocaleTimeString('vi-VN', { hour12: false });
    line.className = 'line ' + level;
    line.textContent = '[' + timestamp + '] ' + message;
    this.logLines.appendChild(line);
    this.logLines.scrollTop = this.logLines.scrollHeight;
  }

  setStatus(text, state = '') {
    this.statusText.textContent = text;
    this.statusDot.className = 'dot' + (state ? ' ' + state : '');
  }

  hideOverlay() {
    this.overlay.style.display = 'none';
  }

  showOverlay(text) {
    this.overlayText.textContent = text;
    this.overlay.style.display = 'flex';
  }

  showNativeOutput() {
    this.canvas.style.display = 'none';
    this.moqCanvas.style.display = 'none';
    this.streamCanvas.style.display = 'none';
    this.nativeVideo.style.display = 'block';
    this.hideOverlay();
  }

  showCanvasOutput() {
    this.nativeVideo.style.display = 'none';
    this.moqCanvas.style.display = 'none';
    this.streamCanvas.style.display = 'none';
    this.canvas.style.display = 'block';
  }

  showMoqOutput(useWebCodecs, useStreamingHevc = false) {
    this.nativeVideo.style.display = 'none';
    this.canvas.style.display =
      !useWebCodecs && !useStreamingHevc ? 'block' : 'none';
    this.moqCanvas.style.display = useWebCodecs ? 'block' : 'none';
    this.streamCanvas.style.display = useStreamingHevc ? 'block' : 'none';
    this.hideOverlay();
  }

  setPlaybackControls(running, sourceType = null) {
    this.loadButton.disabled = running;
    this.stopButton.disabled = !running;
    this.playPauseButton.disabled = !running;
    if (!running) this.setPlayPauseState(false);
    const canSeek = running && sourceType === 'mp4';
    this.seekInput.disabled = !canSeek;
    this.seekButton.disabled = !canSeek;
  }

  // paused=false → showing "Tạm dừng" (playing); paused=true → showing "Phát"
  setPlayPauseState(paused) {
    this.playPauseButton.textContent = paused ? 'Phát' : 'Tạm dừng';
  }

  setReady() {
    this.wasmBadge.textContent = 'wasm: ✅ ready';
    this.wasmBadge.style.color = 'var(--ok)';
    this.setStatus('Sẵn sàng — nhập URL và nhấn Tải luồng');
    this.hideOverlay();
    this.loadButton.disabled = false;
  }

  setWasmError() {
    this.wasmBadge.textContent = 'wasm: ❌ lỗi';
    this.wasmBadge.style.color = 'var(--error)';
  }

  setWasmMissing() {
    this.wasmBadge.textContent = 'wasm: ❌ không tìm thấy';
    this.wasmBadge.style.color = 'var(--error)';
  }

  bindLoad(handler) {
    this.loadButton.addEventListener('click', () => handler(this.urlInput.value.trim()));
    this.urlInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !this.loadButton.disabled) this.loadButton.click();
    });
  }

  bindStop(handler) {
    this.stopButton.addEventListener('click', handler);
  }

  bindPlayPause(handler) {
    this.playPauseButton.addEventListener('click', handler);
  }

  bindSeek(handler) {
    this.seekButton.addEventListener('click', () => handler(this.seekInput.value));
  }
}
