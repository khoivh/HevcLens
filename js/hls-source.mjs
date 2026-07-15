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
  constructor({ fetchImpl, decoder, ui, config, sleep, isStopped }) {
    this.fetch = fetchImpl;
    this.decoder = decoder;
    this.ui = ui;
    this.config = config;
    this.sleep = sleep;
    this.isStopped = isStopped;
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
        const response = await this.fetch(playlistUrl, { cache: 'no-store' });
        if (!response.ok) throw new Error('HTTP ' + response.status + ' fetching playlist');

        const playlistText = await response.text();
        if (!playlistText.trim().startsWith('#EXTM3U')) {
          throw new Error('playlist chưa sẵn sàng');
        }

        const mediaUrl = parseMasterPlaylist(playlistText, playlistUrl);
        if (mediaUrl) {
          const mediaResponse = await this.fetch(mediaUrl, { cache: 'no-store' });
          if (!mediaResponse.ok) {
            throw new Error('HTTP ' + mediaResponse.status + ' fetching media playlist');
          }
          const mediaText = await mediaResponse.text();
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
      const response = await this.fetch(mediaUrl, { cache: 'no-store' });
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
      const response = await this.fetch(initUrl, { cache: 'no-store' });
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
      const response = await this.fetch(segmentUrl, { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const segmentBytes = new Uint8Array(await response.arrayBuffer());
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
    } catch (error) {
      const name = segmentUrl.split('/').pop().split('?')[0];
      this.ui.log('Lỗi decode ' + name + ': ' + error.message, 'error');
    }
  }
}
