function resolveUrl(value, baseUrl) {
  return value.startsWith('http') ? value : baseUrl + value;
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

export function segmentKey(url) {
  return url.split('?')[0];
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
    const response = await this.fetch(masterUrl, { cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status + ' fetching playlist');

    const mediaUrl = parseMasterPlaylist(await response.text(), masterUrl);
    if (mediaUrl) this.ui.log('Master playlist → media: ' + mediaUrl);
    return mediaUrl || masterUrl;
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
      if (!initBytes) {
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
      const decoded = await this.decoder.decodeFmp4Segment(
        new Uint8Array(initBytes),
        segmentBytes,
        segmentIndex,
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
