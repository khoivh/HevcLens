export class Mp4Source {
  constructor({
    fetchImpl,
    decoder,
    ui,
    utils,
    config,
    sleep,
    isStopped,
    isPaused = () => false,
    loadMp4Box = url => import(url),
  }) {
    this.fetch = fetchImpl;
    this.decoder = decoder;
    this.ui = ui;
    this.utils = utils;
    this.config = config;
    this.sleep = sleep;
    this.isStopped = isStopped;
    this.isPaused = isPaused;
    this.loadMp4Box = loadMp4Box;
  }

  request(url, options = {}) {
    const parsed = new URL(url, globalThis.location?.href || 'http://localhost/');
    if (!parsed.username) return this.fetch(url, options);
    if (globalThis.location?.origin) {
      const proxyUrl = globalThis.location.origin +
        '/api/media-proxy?url=' + encodeURIComponent(parsed.href);
      return this.fetch(proxyUrl, options);
    }
    const headers = new Headers(options.headers || {});
    const credentials = decodeURIComponent(parsed.username) + ':' +
      decodeURIComponent(parsed.password);
    headers.set('Authorization', 'Basic ' + btoa(credentials));
    parsed.username = '';
    parsed.password = '';
    return this.fetch(parsed.href, { ...options, headers });
  }

  async fetchSize(mp4Url) {
    // Probe the total size with a 1-byte ranged GET instead of HEAD: some servers
    // reject HEAD (405) but answer GET Range with 206 + Content-Range, which
    // carries the full size (bytes 0-0/TOTAL).
    const response = await this.request(mp4Url, {
      cache: 'no-store',
      headers: { Range: 'bytes=0-0' },
    });
    if (response.status !== 206) {
      throw new Error('Server phải trả HTTP 206 cho Range request, nhận ' + response.status);
    }

    const totalSize = this.utils.parseContentRangeTotal(
      response.headers.get('Content-Range'),
    );
    if (!Number.isFinite(totalSize) || totalSize <= 0) {
      throw new Error('Server không trả Content-Range hợp lệ cho MP4');
    }
    return totalSize;
  }

  async fetchRange(mp4Url, start, end) {
    const response = await this.request(mp4Url, {
      cache: 'no-store',
      headers: { Range: 'bytes=' + start + '-' + end },
    });
    if (response.status !== 206) {
      throw new Error('Nginx phải trả HTTP 206 cho Range request, nhận ' + response.status);
    }

    const buffer = await response.arrayBuffer();
    buffer.fileStart = start;
    return buffer;
  }

  async probeCodec(mp4Url) {
    const { createFile } = await this.loadMp4Box(this.config.mp4boxModuleUrl);
    const mp4box = createFile();
    let codec = null;
    let mp4Error = null;

    mp4box.onError = error => {
      mp4Error = new Error('MP4Box: ' + error);
    };
    mp4box.onReady = info => {
      const videoTrack = info.tracks.find(track =>
        track.video && /^(?:avc1|avc3|hvc1|hev1)/i.test(track.codec)
      );
      if (!videoTrack) {
        mp4Error = new Error('MP4 không có video track H264/AVC hoặc H265/HEVC');
        return;
      }
      codec = videoTrack.codec;
    };

    let offset = 0;
    const totalSize = await this.fetchSize(mp4Url);
    while (offset < totalSize) {
      const rangeEnd = Math.min(
        offset + this.config.mp4RangeBytes - 1,
        totalSize - 1,
      );
      const rangeBuffer = await this.fetchRange(mp4Url, offset, rangeEnd);
      const nextOffset = mp4box.appendBuffer(rangeBuffer);
      if (mp4Error) throw mp4Error;
      if (codec) {
        mp4box.stop?.();
        return codec;
      }
      offset = this.utils.chooseNextRangeOffset(offset, rangeEnd, nextOffset);
    }

    throw new Error('Không đọc được codec video từ MP4');
  }

  async produce(mp4Url, decodedQueue, stats, startSeconds) {
    // TIMING: measure where MP4 (seek) open latency actually goes. Remove once
    // the bottleneck is identified.
    const t0 = Date.now();
    const timeLog = (label) => this.ui.log('⏱ ' + label + ': +' + (Date.now() - t0) + 'ms');

    const { createFile } = await this.loadMp4Box(this.config.mp4boxModuleUrl);
    timeLog('mp4box module loaded');
    const mp4box = createFile();
    const pendingSampleGroups = [];
    let mp4Error = null;
    let segmentIndex = 0;
    let sourceFps = this.config.targetFps;
    let firstDecodeLogged = false;

    mp4box.onError = error => {
      mp4Error = new Error('MP4Box: ' + error);
    };

    mp4box.onReady = info => {
      timeLog('onReady (moov parsed)');
      const videoTrack = info.tracks.find(track =>
        track.video && /^(hvc1|hev1)/i.test(track.codec)
      );
      if (!videoTrack) {
        mp4Error = new Error('MP4 không có video track H265/HEVC');
        return;
      }

      sourceFps = videoTrack.nb_samples / (videoTrack.duration / videoTrack.timescale);
      const durationSeconds = info.duration / info.timescale;
      if (startSeconds >= durationSeconds) {
        mp4Error = new Error(
          'Giây seek vượt thời lượng MP4 ' + durationSeconds.toFixed(1) + 's',
        );
        return;
      }

      const track = mp4box.getTrackById(videoTrack.id);
      const samplesPerSegment = this.utils.calculateGopSampleCount(
        track.samples,
        Math.max(1, Math.round(sourceFps * this.config.mp4SegmentSeconds)),
      );
      mp4box.setExtractionOptions(videoTrack.id, null, {
        nbSamples: samplesPerSegment,
        rapAlignement: false,
      });

      if (startSeconds > 0) {
        const seekInfo = mp4box.seek(startSeconds, true);
        stats.actualStartSeconds = seekInfo.time;
        this.ui.log(
          'Seek MP4: ' + startSeconds.toFixed(1) + 's → RAP ' +
          seekInfo.time.toFixed(1) + 's | byte ' + seekInfo.offset,
        );
      }

      this.ui.log(
        'MP4 ready: ' + videoTrack.video.width + 'x' + videoTrack.video.height +
        ' | ' + sourceFps.toFixed(2) + ' fps | GOP ' + samplesPerSegment +
        ' frames | ' + durationSeconds + 's',
      );
      mp4box.start();
    };

    // mp4box extracts fixed-size batches that can split a GOP mid-way. Decoding
    // a batch that starts on a P/B frame fails with "Could not find ref" and
    // produces block corruption. We re-cut every batch at true keyframes and
    // carry the still-open GOP tail across batches so each decode unit is a
    // self-contained GOP.
    let keyframeCarry = [];
    let extractionTrackId = null;

    mp4box.onSamples = (id, user, samples) => {
      extractionTrackId = id;
      const { groups, carry } = this.utils.splitSamplesAtKeyframes(
        keyframeCarry,
        samples,
        false,
      );
      keyframeCarry = carry;
      for (const group of groups) pendingSampleGroups.push({ id, samples: group });
    };

    const decodeGroup = async (samples) => {
      const startedAt = Date.now();
      if (!this.decoder.feedMp4SampleAsync) {
        const decoded = await this.decoder.decodeHevcSamples(
          samples,
          segmentIndex++,
          sourceFps,
          true,
        );
        decoded.decodeMs = Date.now() - startedAt;
        decodedQueue.push(decoded);
        return;
      }
      const frameInterval = 1000 / Math.max(1, sourceFps);
      for (const sample of samples) {
        if (this.isStopped()) return;
        while (this.isPaused() && !this.isStopped()) await this.sleep(20);
        const accepted = await this.decoder.feedMp4SampleAsync(sample, {
          sleep: this.sleep,
          isStopped: this.isStopped,
        });
        if (!accepted) throw new Error('libavcodec không nhận HEVC access unit');
        stats.renderedFrames = (stats.renderedFrames || 0) + 1;
        await this.sleep(frameInterval);
      }
      segmentIndex++;
      if (!firstDecodeLogged) {
        firstDecodeLogged = true;
        timeLog('first access units queued to libavcodec (+' +
          (Date.now() - startedAt) + 'ms)');
      }
    };

    const drainSegments = async () => {
      while (pendingSampleGroups.length > 0 && !this.isStopped()) {
        const sampleGroup = pendingSampleGroups.shift();
        await decodeGroup(sampleGroup.samples);

        const lastSample = sampleGroup.samples[sampleGroup.samples.length - 1];
        mp4box.releaseUsedSamples(sampleGroup.id, lastSample.number + 1);
      }
    };

    let offset = 0;
    const totalSize = await this.fetchSize(mp4Url);
    timeLog('fetchSize (HEAD) done');
    this.ui.log('MP4 size: ' + (totalSize / 1024 / 1024).toFixed(1) + ' MB | Range ' +
      (this.config.mp4RangeBytes / 1024 / 1024).toFixed(1) + ' MB');

    let rangeCount = 0;
    let bytesFetched = 0;
    while (!this.isStopped() && offset < totalSize) {
      const rangeEnd = Math.min(
        offset + this.config.mp4RangeBytes - 1,
        totalSize - 1,
      );
      const rangeBuffer = await this.fetchRange(mp4Url, offset, rangeEnd);
      rangeCount++;
      bytesFetched += rangeEnd - offset + 1;
      const nextOffset = mp4box.appendBuffer(rangeBuffer);
      if (mp4Error) throw mp4Error;
      // Report how much we had to download before the first GOP was decodable.
      if (!firstDecodeLogged && pendingSampleGroups.length > 0) {
        this.ui.log('⏱ reached first GOP after ' + rangeCount + ' ranges, ' +
          (bytesFetched / 1024 / 1024).toFixed(2) + ' MB downloaded');
      }
      await drainSegments();
      offset = this.utils.chooseNextRangeOffset(offset, rangeEnd, nextOffset);
    }

    if (!this.isStopped()) {
      mp4box.flush();
      if (mp4Error) throw mp4Error;
      await drainSegments();

      // Decode the final still-open GOP held in the keyframe carry buffer.
      if (keyframeCarry.length) {
        const { groups } = this.utils.splitSamplesAtKeyframes(keyframeCarry, [], true);
        keyframeCarry = [];
        for (const group of groups) {
          if (this.isStopped()) break;
          await decodeGroup(group);
          const lastSample = group[group.length - 1];
          if (extractionTrackId !== null) {
            mp4box.releaseUsedSamples(extractionTrackId, lastSample.number + 1);
          }
        }
      }
    }
    stats.completed = true;
  }
}
