const DEFAULT_CONNECT_TIMEOUT_MS = 10000;

export function parseWebRtcUrl(value) {
  const url = new URL(String(value || '').trim());
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  url.username = '';
  url.password = '';
  url.pathname = url.pathname.replace(/\/+$/, '') + (
    url.pathname.replace(/\/+$/, '').endsWith('/whep') ? '' : '/whep'
  );
  return { endpoint: url.toString(), username, password };
}

export function isWebRtcUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return /\/whep\/?$/i.test(url.pathname) || url.port === '8889';
  } catch {
    return false;
  }
}

export function codecFromAnswerSdp(sdp) {
  const video = String(sdp || '').split(/\r?\nm=video /i)[1];
  if (!video) return null;
  const payload = video.split(/\r?\n/, 1)[0].trim().split(/\s+/)[2];
  if (!payload) return null;
  const match = video.match(new RegExp(
    '(?:^|\\r?\\n)a=rtpmap:' + payload + '\\s+([^/\\s]+)',
    'i',
  ));
  return match ? match[1].toUpperCase() : null;
}

function authorizationHeader(username, password) {
  if (!username) return {};
  const bytes = new TextEncoder().encode(username + ':' + password);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { Authorization: 'Basic ' + btoa(binary) };
}

function parseIceServers(linkHeader) {
  if (!linkHeader) return [];
  const servers = [];
  for (const part of linkHeader.split(/,\s*(?=<)/)) {
    const url = part.match(/<([^>]+)>/i)?.[1];
    if (!url || !/rel="ice-server"/i.test(part)) continue;
    const server = { urls: [url] };
    const username = part.match(/;\s*username="([^"]*)"/i)?.[1];
    const credential = part.match(/;\s*credential="([^"]*)"/i)?.[1];
    if (username !== undefined) server.username = username;
    if (credential !== undefined) server.credential = credential;
    servers.push(server);
  }
  return servers;
}

function waitForIceGathering(peerConnection) {
  if (peerConnection.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    const onChange = () => {
      if (peerConnection.iceGatheringState !== 'complete') return;
      peerConnection.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    peerConnection.addEventListener('icegatheringstatechange', onChange);
  });
}

export class WebRtcPlayer {
  constructor({
    video,
    fetchImpl,
    RTCPeerConnectionClass,
    RTCSessionDescriptionClass,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  }) {
    this.video = video;
    this.fetch = fetchImpl;
    this.RTCPeerConnectionClass = RTCPeerConnectionClass;
    this.RTCSessionDescriptionClass = RTCSessionDescriptionClass;
    this.connectTimeoutMs = connectTimeoutMs;
    this.peerConnection = null;
    this.sessionUrl = null;
    this.playbackError = null;
    this.codec = null;
    this.authHeaders = {};
  }

  isSupported() {
    return Boolean(this.RTCPeerConnectionClass);
  }

  async play(value) {
    this.stop();
    if (!this.isSupported()) throw new Error('Trình duyệt không hỗ trợ WebRTC');

    const { endpoint, username, password } = parseWebRtcUrl(value);
    this.authHeaders = authorizationHeader(username, password);
    this.playbackError = null;
    this.codec = null;

    const optionsResponse = await this.fetch(endpoint, {
      method: 'OPTIONS',
      headers: this.authHeaders,
    });
    if (!optionsResponse.ok) {
      throw new Error('WHEP OPTIONS trả HTTP ' + optionsResponse.status);
    }

    const peerConnection = new this.RTCPeerConnectionClass({
      iceServers: parseIceServers(optionsResponse.headers.get('Link')),
    });
    this.peerConnection = peerConnection;
    peerConnection.addTransceiver('video', { direction: 'recvonly' });
    peerConnection.addTransceiver('audio', { direction: 'recvonly' });

    let resolveTrack;
    const trackReady = new Promise(resolve => {
      resolveTrack = resolve;
      peerConnection.ontrack = event => {
        if (event.track?.kind !== 'video') return;
        const stream = event.streams?.[0] || new MediaStream([event.track]);
        this.video.srcObject = stream;
        resolveTrack();
      };
      peerConnection.onconnectionstatechange = () => {
        if (!['failed', 'closed'].includes(peerConnection.connectionState)) return;
        this.playbackError = new Error(
          'Kết nối WebRTC ' + peerConnection.connectionState,
        );
      };
    });

    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    await waitForIceGathering(peerConnection);

    const response = await this.fetch(endpoint, {
      method: 'POST',
      headers: {
        ...this.authHeaders,
        'Content-Type': 'application/sdp',
      },
      body: peerConnection.localDescription.sdp,
    });
    if (response.status !== 201) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        'WHEP POST trả HTTP ' + response.status + (detail ? ': ' + detail : ''),
      );
    }

    const location = response.headers.get('Location');
    if (location) this.sessionUrl = new URL(location, endpoint).toString();
    const answerSdp = await response.text();
    this.codec = codecFromAnswerSdp(answerSdp);
    if (!this.codec) {
      throw new Error(
        'MediaMTX không chọn được video codec; trình duyệt có thể không hỗ trợ H.265 WebRTC',
      );
    }
    await peerConnection.setRemoteDescription(
      new this.RTCSessionDescriptionClass({ type: 'answer', sdp: answerSdp }),
    );
    let timeout;
    try {
      await Promise.race([
        trackReady,
        new Promise((resolve, reject) => {
          timeout = setTimeout(() => {
            reject(new Error('WebRTC không nhận được video track'));
          }, this.connectTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    await this.video.play();
    return this.codec;
  }

  pause() {
    this.video.pause();
  }

  resume() {
    return this.video.play();
  }

  isEnded() {
    return false;
  }

  getError() {
    return this.playbackError;
  }

  getDecodedFrameCount() {
    return this.video.getVideoPlaybackQuality?.().totalVideoFrames ?? null;
  }

  stop() {
    const sessionUrl = this.sessionUrl;
    this.sessionUrl = null;
    if (sessionUrl) {
      this.fetch(sessionUrl, {
        method: 'DELETE',
        headers: this.authHeaders,
      }).catch(() => {});
    }
    if (this.peerConnection) {
      this.peerConnection.close();
      this.peerConnection = null;
    }
    this.video.pause();
    this.video.srcObject = null;
    this.playbackError = null;
    this.codec = null;
  }
}
