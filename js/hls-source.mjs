function resolveUrl(value, baseUrl) {
  return value.startsWith('http') ? value : baseUrl + value;
}

export function normalizeHlsPlaylistUrl(value) {
  const input = String(value || '').trim();
  if (!input) return input;

  const base = 'http://localhost';
  const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
  const isRootRelative = input.startsWith('/');
  const url = new URL(input, base);
  const pathname = url.pathname;
  const lastSegment = pathname.substring(pathname.lastIndexOf('/') + 1);

  if (
    pathname.toLowerCase().endsWith('.m3u8') ||
    pathname.toLowerCase().endsWith('.mp4') ||
    lastSegment.includes('.')
  ) {
    return input;
  }

  url.pathname = pathname.endsWith('/')
    ? pathname + 'index.m3u8'
    : pathname + '/index.m3u8';

  if (isAbsolute) return url.toString();
  const relative = url.pathname + url.search + url.hash;
  return isRootRelative ? relative : relative.replace(/^\//, '');
}

export function isLikelyHlsPageUrl(value) {
  const input = String(value || '').trim();
  if (!input) return false;

  const url = new URL(input, 'http://localhost');
  const pathname = url.pathname;
  const lastSegment = pathname.substring(pathname.lastIndexOf('/') + 1);
  return !pathname.toLowerCase().endsWith('.m3u8') &&
    !pathname.toLowerCase().endsWith('.mp4') &&
    !lastSegment.includes('.');
}

export function parseMasterPlaylist(playlistText, masterUrl) {
  if (!playlistText.includes('#EXT-X-STREAM-INF')) return null;
  const baseUrl = masterUrl.substring(0, masterUrl.lastIndexOf('/') + 1);

  for (const line of playlistText.split('\n')) {
    const value = line.trim();
    if (value && !value.startsWith('#')) return resolveUrl(value, baseUrl);
  }

  throw new Error('Không tìm thấy media stream trong master playlist');
}

export function parseMediaPlaylist(playlistText, baseUrl) {
  const lines = playlistText.split('\n').map(line => line.trim());
  const segments = [];
  let initUrl = null;
  let skipNext = false;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MAP:')) {
      const match = line.match(/URI="([^"]+)"/);
      if (match) initUrl = resolveUrl(match[1], baseUrl);
    } else if (line === '#EXT-X-GAP') {
      skipNext = true;
    } else if (line && !line.startsWith('#')) {
      if (!skipNext) segments.push(resolveUrl(line, baseUrl));
      skipNext = false;
    }
  }

  return { initUrl, segments };
}

function isMasterPlaylist(playlistText) {
  return playlistText.includes('#EXT-X-STREAM-INF');
}

export function codecFromPlaylist(playlistText) {
  const match = String(playlistText || '').match(/\bCODECS="([^"]+)"/i);
  return match ? match[1].split(',')[0].trim() : null;
}

export function mediaSegmentCount(playlistText, playlistUrl) {
  if (!playlistText.trim().startsWith('#EXTM3U')) return false;
  if (isMasterPlaylist(playlistText)) return 0;

  const baseUrl = playlistUrl.substring(0, playlistUrl.lastIndexOf('/') + 1);
  return parseMediaPlaylist(playlistText, baseUrl).segments.length;
}

export function hasPlayableMediaPlaylist(playlistText, playlistUrl, minSegments = 1) {
  return mediaSegmentCount(playlistText, playlistUrl) >= minSegments;
}

export function segmentKey(url) {
  return url.split('?')[0];
}

export function segmentExtension(url) {
  const path = url.split('?')[0].split('#')[0];
  const name = path.substring(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot === -1 ? 'ts' : name.substring(dot + 1).toLowerCase();
}

export class HlsSource {
  constructor({
    fetchImpl,
    decoder,
    ui,
    config,
    sleep,
    isStopped,
    isPaused = () => false,
    loadMp4Box = url => import(url),
  }) {
    this.fetch = fetchImpl;
    this.decoder = decoder;
    this.ui = ui;
    this.config = config;
    this.sleep = sleep;
    this.isStopped = isStopped;
    this.isPaused = isPaused;
    this.loadMp4Box = loadMp4Box;
    this.mp4box = null;
    this.mp4Offset = 0;
    this.pendingSamples = [];
    this.mp4Error = null;
    this.codec = null;
  }

  request(url, options = {}) {
    const parsed = new URL(url, globalThis.location?.href || 'http://localhost/');
    if (!parsed.username) return this.fetch(url, options);
    const headers = new Headers(options.headers || {});
    const credentials = decodeURIComponent(parsed.username) + ':' +
      decodeURIComponent(parsed.password);
    headers.set('Authorization', 'Basic ' + btoa(credentials));
    parsed.username = '';
    parsed.password = '';
    return this.fetch(parsed.href, { ...options, headers });
  }

  async resolveMediaPlaylist(masterUrl) {
    const playlistUrl = normalizeHlsPlaylistUrl(masterUrl);
    const pageUrl = playlistUrl !== masterUrl;
    if (pageUrl) this.ui.log('MediaMTX page → đợi HLS: ' + playlistUrl);

    const maxAttempts = this.config.hlsPlaylistReadyRetries ?? 20;
    const retryDelayMs = this.config.hlsPlaylistReadyRetryDelayMs ?? 300;
    const minSegments = this.config.hlsPlaylistReadyMinSegments ?? 2;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts && !this.isStopped(); attempt++) {
      try {
        const response = await this.request(playlistUrl, { cache: 'no-store' });
        if (!response.ok) throw new Error('HTTP ' + response.status + ' fetching playlist');

        const playlistText = await response.text();
        this.codec = codecFromPlaylist(playlistText) || this.codec;
        if (!playlistText.trim().startsWith('#EXTM3U')) {
          throw new Error('playlist chưa sẵn sàng');
        }

        const mediaUrl = parseMasterPlaylist(playlistText, playlistUrl);
        if (mediaUrl) {
          const mediaResponse = await this.request(mediaUrl, { cache: 'no-store' });
          if (!mediaResponse.ok) {
            throw new Error('HTTP ' + mediaResponse.status + ' fetching media playlist');
          }
          const mediaText = await mediaResponse.text();
          this.codec = codecFromPlaylist(mediaText) || this.codec;
          if (!hasPlayableMediaPlaylist(mediaText, mediaUrl, minSegments)) {
            throw new Error('media playlist chưa đủ segment');
          }
          this.ui.log('Master playlist → media: ' + mediaUrl);
          return mediaUrl;
        }

        if (!hasPlayableMediaPlaylist(playlistText, playlistUrl, minSegments)) {
          throw new Error('playlist chưa đủ segment');
        }
        return playlistUrl;
      } catch (error) {
        lastError = error;
        if (attempt >= maxAttempts || this.isStopped()) break;
        await this.sleep(retryDelayMs);
      }
    }

    throw lastError || new Error('Không resolve được HLS playlist');
  }

  async produce(mediaUrl, decodedQueue, stats) {
    const baseUrl = mediaUrl.substring(0, mediaUrl.lastIndexOf('/') + 1);
    const seenKeys = new Set();
    let initBytes = null;
    let segmentIndex = 0;
    let initialPlaylistHandled = false;

    while (!this.isStopped()) {
      const playlistText = await this.fetchPlaylist(mediaUrl);
      if (!playlistText) continue;

      const { initUrl, segments } = parseMediaPlaylist(playlistText, baseUrl);
      if (!initBytes && initUrl) {
        initBytes = await this.fetchInit(initUrl);
        if (!initBytes) continue;
      }
      if (!initBytes && initUrl) {
        await this.sleep(500);
        continue;
      }

      if (!initialPlaylistHandled && segments.length > 0) {
        for (const oldSegment of segments.slice(0, -1)) {
          seenKeys.add(segmentKey(oldSegment));
        }
        initialPlaylistHandled = true;
      }

      const newSegments = segments.filter(segment => !seenKeys.has(segmentKey(segment)));
      if (newSegments.length === 0) {
        await this.sleep(300);
        continue;
      }

      for (const segment of newSegments) seenKeys.add(segmentKey(segment));
      const segmentUrl = newSegments[newSegments.length - 1];
      await this.decodeSegment(
        segmentUrl,
        initBytes,
        segmentIndex++,
        decodedQueue,
        stats,
      );
    }
  }

  async fetchPlaylist(mediaUrl) {
    try {
      const response = await this.request(mediaUrl, { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.text();
    } catch (error) {
      this.ui.log('Lỗi fetch playlist: ' + error.message, 'error');
      await this.sleep(2000);
      return null;
    }
  }

  async fetchInit(initUrl) {
    try {
      this.ui.log('Fetching init: ' + initUrl.split('/').pop());
      const response = await this.request(initUrl, { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return Array.from(new Uint8Array(await response.arrayBuffer()));
    } catch (error) {
      this.ui.log('Lỗi fetch init: ' + error.message, 'error');
      await this.sleep(1000);
      return null;
    }
  }

  async decodeSegment(segmentUrl, initBytes, segmentIndex, decodedQueue, stats) {
    try {
      const startedAt = Date.now();
      const response = await this.request(segmentUrl, { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const segmentBytes = new Uint8Array(await response.arrayBuffer());
      if (!this.decoder.feedMp4SampleAsync) {
        const decoded = initBytes
          ? await this.decoder.decodeFmp4Segment(
            new Uint8Array(initBytes),
            segmentBytes,
            segmentIndex,
          )
          : await this.decoder.decodeHlsSegment(
            segmentBytes,
            segmentIndex,
            segmentExtension(segmentUrl),
          );
        decoded.decodeMs = Date.now() - startedAt;
        while (decodedQueue.length >= this.config.maxQueueSegments) {
          decodedQueue.shift();
          stats.droppedSegments++;
        }
        decodedQueue.push(decoded);
        return;
      }
      if (!initBytes || segmentExtension(segmentUrl) === 'ts') {
        throw new Error(
          'HLS MPEG-TS H265 không được hỗ trợ bởi pipeline libavcodec; ' +
          'hãy dùng HLS fMP4 có EXT-X-MAP',
        );
      }
      await this.decodeFmp4Segment(
        new Uint8Array(initBytes),
        segmentBytes,
        stats,
      );
      stats.lastDecodeMs = Date.now() - startedAt;
    } catch (error) {
      const name = segmentUrl.split('/').pop().split('?')[0];
      this.ui.log('Lỗi decode ' + name + ': ' + error.message, 'error');
    }
  }

  async ensureFmp4Demuxer(initBytes) {
    if (this.mp4box) return;
    const { createFile } = await this.loadMp4Box(this.config.mp4boxModuleUrl);
    this.mp4box = createFile();
    this.mp4box.onError = error => {
      this.mp4Error = new Error('MP4Box HLS: ' + error);
    };
    this.mp4box.onReady = info => {
      const track = info.tracks.find(item =>
        item.video && /^(hvc1|hev1)/i.test(item.codec)
      );
      if (!track) {
        this.mp4Error = new Error('HLS fMP4 không có track H265/HEVC');
        return;
      }
      this.mp4box.setExtractionOptions(track.id, null, {
        nbSamples: 1000,
        rapAlignement: false,
      });
      this.mp4box.start();
    };
    this.mp4box.onSamples = (id, user, samples) => {
      this.pendingSamples.push(...samples.map(sample => ({
        ...sample,
        data: sample.data.slice(),
      })));
      const last = samples[samples.length - 1];
      if (last) this.mp4box.releaseUsedSamples(id, last.number + 1);
    };
    const initBuffer = initBytes.slice().buffer;
    initBuffer.fileStart = 0;
    this.mp4Offset = initBuffer.byteLength;
    this.mp4box.appendBuffer(initBuffer);
    if (this.mp4Error) throw this.mp4Error;
  }

  async decodeFmp4Segment(initBytes, segmentBytes, stats) {
    await this.ensureFmp4Demuxer(initBytes);
    const buffer = segmentBytes.slice().buffer;
    buffer.fileStart = this.mp4Offset;
    this.mp4Offset += buffer.byteLength;
    this.mp4box.appendBuffer(buffer);
    if (this.mp4Error) throw this.mp4Error;

    const frameInterval = 1000 / Math.max(1, this.config.targetFps);
    while (this.pendingSamples.length && !this.isStopped()) {
      while (this.isPaused() && !this.isStopped()) await this.sleep(20);
      const sample = this.pendingSamples.shift();
      const accepted = await this.decoder.feedMp4SampleAsync(sample, {
        sleep: this.sleep,
        isStopped: this.isStopped,
      });
      if (!accepted) throw new Error('libavcodec không nhận HEVC access unit HLS');
      stats.renderedFrames = (stats.renderedFrames || 0) + 1;
      await this.sleep(frameInterval);
    }
  }
}
