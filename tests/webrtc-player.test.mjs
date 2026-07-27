import test from 'node:test';
import assert from 'node:assert/strict';
import {
  codecFromAnswerSdp,
  isWebRtcUrl,
  parseWebRtcUrl,
} from '../js/webrtc-player.mjs';

test('recognizes MediaMTX WebRTC page and WHEP URLs', () => {
  assert.equal(isWebRtcUrl('http://host:8889/camera/'), true);
  assert.equal(isWebRtcUrl('https://host/live/whep'), true);
  assert.equal(isWebRtcUrl('http://host:8888/camera/index.m3u8'), false);
});

test('normalizes page URL to WHEP and extracts credentials', () => {
  const parsed = parseWebRtcUrl(
    'http://test:12345678%40X@192.168.105.18:8889/camera/',
  );
  assert.equal(parsed.endpoint, 'http://192.168.105.18:8889/camera/whep');
  assert.equal(parsed.username, 'test');
  assert.equal(parsed.password, '12345678@X');
});

test('reads the selected video codec from WHEP answer SDP', () => {
  const h264 = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=rtpmap:96 H264/90000',
  ].join('\r\n');
  const h265 = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 100',
    'a=rtpmap:100 H265/90000',
  ].join('\r\n');
  assert.equal(codecFromAnswerSdp(h264), 'H264');
  assert.equal(codecFromAnswerSdp(h265), 'H265');
});
