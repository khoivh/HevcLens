export class FfmpegDecoder {
  constructor({ FFmpegClass, utils, frameSize, config, log, origin }) {
    this.FFmpegClass = FFmpegClass;
    this.utils = utils;
    this.frameSize = frameSize;
    this.config = config;
    this.log = log;
    this.origin = origin;
    this.ffmpeg = null;
    this.latestDiagnostic = null;
    this.successfulGops = 0;
  }

  async load() {
    this.latestDiagnostic = null;
    if (this.ffmpeg) {
      this.ffmpeg.terminate();
      this.ffmpeg = null;
    }

    const nextFfmpeg = new this.FFmpegClass();
    nextFfmpeg.on('log', ({ message }) => {
      if (this.utils.shouldLogFfmpegMessage(message)) {
        this.latestDiagnostic = message;
        this.log('[ffmpeg] ' + message, 'warn');
      }
    });

    const coreBaseUrl = this.origin + this.config.ffmpegCorePath;
    const loadOptions = {
      coreURL: coreBaseUrl + 'ffmpeg-core.js',
      wasmURL: coreBaseUrl + 'ffmpeg-core.wasm',
    };
    // The multi-thread core needs its worker script; the single-thread one has
    // none and rejects the option.
    if (this.config.ffmpegWorkerFile) {
      loadOptions.workerURL = coreBaseUrl + this.config.ffmpegWorkerFile;
    }
    await nextFfmpeg.load(loadOptions);

    this.ffmpeg = nextFfmpeg;
    this.successfulGops = 0;
  }

  async rotate(reason) {
    this.log('Tái tạo FFmpeg worker: ' + reason, 'warn');
    await this.load();
    this.log('FFmpeg worker mới sẵn sàng.');
  }

  async ensureCapacity() {
    if (this.utils.shouldRotateFfmpeg(
      this.successfulGops,
      this.config.maxFfmpegGops,
    )) {
      await this.rotate(this.config.maxFfmpegGops + ' GOP đã decode');
    }
  }

  async decodeFmp4Segment(initData, segmentData, segmentIndex) {
    await this.ensureCapacity();
    const inputName = 'in' + segmentIndex + '.mp4';
    const outputName = 'out' + segmentIndex + '.yuv';
    const combined = new Uint8Array(initData.length + segmentData.length);
    combined.set(initData, 0);
    combined.set(segmentData, initData.length);

    const decoded = await this.decodeFile({
      inputName,
      outputName,
      inputData: combined,
      buildArgs: () => this.utils.buildDecodeArgs(
        inputName,
        outputName,
        this.config.targetFps,
      ),
      logArgs: segmentIndex === 0,
    });

    this.log(
      'seg' + segmentIndex + ': H265 → YUV420p=' + decoded.raw.length +
      'B | ' + decoded.frameCount + ' frames',
    );
    this.successfulGops++;
    return decoded;
  }

  async decodeHlsSegment(segmentData, segmentIndex, extension = 'ts') {
    await this.ensureCapacity();
    const safeExtension = /^[a-z0-9]+$/i.test(extension) ? extension : 'ts';
    const inputName = 'hls' + segmentIndex + '.' + safeExtension;
    const outputName = 'hls' + segmentIndex + '.yuv';

    const decoded = await this.decodeFile({
      inputName,
      outputName,
      inputData: segmentData,
      buildArgs: () => this.utils.buildDecodeArgs(
        inputName,
        outputName,
        this.config.targetFps,
      ),
      logArgs: segmentIndex === 0,
    });

    this.log(
      'hls' + segmentIndex + ': segment → YUV420p=' + decoded.raw.length +
      'B | ' + decoded.frameCount + ' frames',
    );
    this.successfulGops++;
    return decoded;
  }

  async decodeHevcSamples(samples, segmentIndex, sourceFps, allowMemoryRetry = true) {
    await this.ensureCapacity();
    try {
      const decoded = await this.decodeHevcSamplesOnce(samples, segmentIndex, sourceFps);
      this.successfulGops++;
      return decoded;
    } catch (error) {
      if (!allowMemoryRetry || !this.utils.isFfmpegMemoryError(
        error,
        this.latestDiagnostic,
      )) {
        throw error;
      }

      await this.rotate('WASM hết bộ nhớ tại vod' + segmentIndex);
      return this.decodeHevcSamples(samples, segmentIndex, sourceFps, false);
    }
  }

  async decodeHevcSamplesOnce(samples, segmentIndex, sourceFps) {
    const inputName = 'vod' + segmentIndex + '.hevc';
    const outputName = 'vod' + segmentIndex + '.yuv';
    this.latestDiagnostic = null;

    const decoded = await this.decodeFile({
      inputName,
      outputName,
      inputData: this.utils.samplesToAnnexB(samples),
      buildArgs: () => this.utils.buildHevcDecodeArgs(
        inputName,
        outputName,
        sourceFps,
      ),
      errorPrefix: 'vod' + segmentIndex + ' ffmpeg.exec: ',
    });

    // DIAGNOSTIC: log frame count + output size + how many GOPs this worker has
    // decoded, plus any ffmpeg diagnostic seen during this decode. A frameCount
    // drop or an ffmpeg ref/conceal warning right before corruption pinpoints
    // the cause. Remove once diagnosed.
    this.log(
      'vod' + segmentIndex + ': Annex-B H265 → YUV420p | ' +
      decoded.frameCount + ' frames | ' + decoded.raw.length + 'B | worker-gop ' +
      this.successfulGops +
      (this.latestDiagnostic ? ' | ⚠ ffmpeg: ' + this.latestDiagnostic : ''),
    );
    return decoded;
  }

  async decodeFile({
    inputName,
    outputName,
    inputData,
    buildArgs,
    logArgs = false,
    errorPrefix = '',
  }) {
    let sourceSize = null;
    const dimensionListener = ({ message }) => {
      const match = message.match(/Video: (?:hevc|h264).*?(\d{2,5})x(\d{2,5})/i);
      if (match) {
        sourceSize = {
          width: parseInt(match[1], 10),
          height: parseInt(match[2], 10),
        };
      }
    };

    try {
      this.ffmpeg.on('log', dimensionListener);
      await this.ffmpeg.writeFile(inputName, inputData);
      const args = this.withThreads(buildArgs());
      if (logArgs) this.log('FFmpeg args: ' + args.join(' '));

      let exitCode;
      try {
        exitCode = await this.ffmpeg.exec(args);
      } catch (error) {
        if (!errorPrefix) throw error;
        throw new Error(
          errorPrefix + this.utils.getErrorMessage(error, this.latestDiagnostic),
        );
      }
      if (exitCode !== 0) throw new Error('FFmpeg exit code ' + exitCode);

      const raw = await this.ffmpeg.readFile(outputName);
      if (!sourceSize) throw new Error('Không đọc được kích thước video từ FFmpeg');
      const frameCount = Math.floor(
        raw.length / this.frameSize(sourceSize.width, sourceSize.height),
      );
      if (frameCount === 0) throw new Error('FFmpeg không xuất được frame YUV hoàn chỉnh');
      return { raw, sourceSize, frameCount };
    } finally {
      this.ffmpeg.off('log', dimensionListener);
      await this.deleteFile(outputName);
      await this.deleteFile(inputName);
    }
  }

  // `-threads` is a global option and must precede the input. Only the
  // multi-thread core honours it; the single-thread core ignores it, so the
  // flag is omitted entirely when unconfigured.
  withThreads(args) {
    const threads = this.config.ffmpegThreads;
    if (!threads || threads < 2) return args;
    return ['-threads', String(threads), ...args];
  }

  async deleteFile(path) {
    try {
      await this.ffmpeg.deleteFile(path);
    } catch (_) {}
  }
}
