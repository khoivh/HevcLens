export class Mp4Source {
  constructor({
    fetchImpl,
    decoder,
    ui,
    utils,
    config,
    sleep,
    isStopped,
    loadMp4Box = url => import(url),
  }) {
    this.fetch = fetchImpl;
    this.decoder = decoder;
    this.ui = ui;
    this.utils = utils;
    this.config = config;
    this.sleep = sleep;
    this.isStopped = isStopped;
    this.loadMp4Box = loadMp4Box;
  }

  async fetchSize(mp4Url) {
    const response = await this.fetch(mp4Url, { method: 'HEAD', cache: 'no-store' });
    if (!response.ok) {
      throw new Error('HTTP ' + response.status + ' khi đọc metadata MP4');
    }

    const totalSize = parseInt(response.headers.get('Content-Length'), 10);
    if (!Number.isFinite(totalSize) || totalSize <= 0) {
      throw new Error('Nginx không trả Content-Length hợp lệ cho MP4');
    }
    return totalSize;
  }

  async fetchRange(mp4Url, start, end) {
    const response = await this.fetch(mp4Url, {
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
    const { createFile } = await this.loadMp4Box(this.config.mp4boxModuleUrl);
    const mp4box = createFile();
    const pendingSampleGroups = [];
    let mp4Error = null;
    let segmentIndex = 0;
    let sourceFps = this.config.targetFps;

    mp4box.onError = error => {
      mp4Error = new Error('MP4Box: ' + error);
    };

    mp4box.onReady = info => {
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

    mp4box.onSamples = (id, user, samples) => {
      pendingSampleGroups.push({ id, samples });
    };

    const drainSegments = async () => {
      while (pendingSampleGroups.length > 0 && !this.isStopped()) {
        while (
          decodedQueue.length >= this.config.maxQueueSegments &&
          !this.isStopped()
        ) {
          await this.sleep(20);
        }
        if (this.isStopped()) return;

        const sampleGroup = pendingSampleGroups.shift();
        const startedAt = Date.now();
        const decoded = await this.decoder.decodeHevcSamples(
          sampleGroup.samples,
          segmentIndex++,
          sourceFps,
          true,
        );
        decoded.decodeMs = Date.now() - startedAt;
        decodedQueue.push(decoded);

        const lastSample = sampleGroup.samples[sampleGroup.samples.length - 1];
        mp4box.releaseUsedSamples(sampleGroup.id, lastSample.number + 1);
      }
    };

    let offset = 0;
    const totalSize = await this.fetchSize(mp4Url);
    this.ui.log('MP4 size: ' + (totalSize / 1024 / 1024).toFixed(1) + ' MB | Range 8 MB');

    while (!this.isStopped() && offset < totalSize) {
      const rangeEnd = Math.min(
        offset + this.config.mp4RangeBytes - 1,
        totalSize - 1,
      );
      const rangeBuffer = await this.fetchRange(mp4Url, offset, rangeEnd);
      const nextOffset = mp4box.appendBuffer(rangeBuffer);
      if (mp4Error) throw mp4Error;
      await drainSegments();
      offset = this.utils.chooseNextRangeOffset(offset, rangeEnd, nextOffset);
    }

    if (!this.isStopped()) {
      mp4box.flush();
      if (mp4Error) throw mp4Error;
      await drainSegments();
    }
    stats.completed = true;
  }
}
