const SETUP_TYPE = 0x2f00n;
const MSG_SUBSCRIBE = 0x03n;
const MSG_SUBSCRIBE_OK = 0x04n;
const MSG_REQUEST_ERROR = 0x05n;
const SUBGROUP_TYPE_MASK = 0x90n;
const SUBGROUP_TYPE_BITS = 0x10n;
const SUBGROUP_PROPS_BIT = 0x01n;
const PARAM_AUTH_TOKEN = 0x03n;
const USE_VALUE = 3n;
const NAMESPACE = 'stream';
const VIDEO_REQUEST_ID = 10n;

function concat(...arrays) {
  const length = arrays.reduce((total, array) => total + array.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const array of arrays) {
    output.set(array, offset);
    offset += array.length;
  }
  return output;
}

export function encodeVarint(value) {
  const v = BigInt(value);
  if (v < 128n) return new Uint8Array([Number(v)]);
  if (v < 16384n) {
    return new Uint8Array([0x80 | Number(v >> 8n), Number(v & 0xffn)]);
  }
  if (v < 2097152n) {
    return new Uint8Array([
      0xc0 | Number(v >> 16n),
      Number((v >> 8n) & 0xffn),
      Number(v & 0xffn),
    ]);
  }
  if (v < 268435456n) {
    return new Uint8Array([
      0xe0 | Number(v >> 24n),
      Number((v >> 16n) & 0xffn),
      Number((v >> 8n) & 0xffn),
      Number(v & 0xffn),
    ]);
  }
  throw new Error('MOQT varint quá lớn');
}

function encodeString(value) {
  const bytes = new TextEncoder().encode(value);
  return concat(encodeVarint(bytes.length), bytes);
}

function encodeNamespace(parts) {
  const values = Array.from(parts);
  return concat(encodeVarint(values.length), ...values.map(encodeString));
}

// Exported for byte-level protocol tests; production calls the private helper.
export const encodeNamespaceForTest = encodeNamespace;

function encodeMessage(type, payload) {
  if (payload.length > 65535) throw new Error('MOQT control message quá lớn');
  return concat(
    encodeVarint(type),
    new Uint8Array([(payload.length >> 8) & 0xff, payload.length & 0xff]),
    payload,
  );
}

export function splitAvcc(data) {
  const nalus = [];
  let offset = 0;
  while (offset + 4 <= data.length) {
    const length =
      data[offset] * 0x1000000 +
      (data[offset + 1] << 16) +
      (data[offset + 2] << 8) +
      data[offset + 3];
    offset += 4;
    if (length <= 0 || offset + length > data.length) {
      throw new Error('Access unit AVCC không hợp lệ');
    }
    nalus.push(data.slice(offset, offset + length));
    offset += length;
  }
  if (offset !== data.length) throw new Error('Access unit AVCC còn byte thừa');
  return nalus;
}

export function hevcNaluType(nalu) {
  return (nalu[0] >> 1) & 0x3f;
}

export function isHevcRandomAccess(data) {
  return splitAvcc(data).some(nalu => {
    const type = hevcNaluType(nalu);
    return type >= 16 && type <= 23;
  });
}

function makeHvcCDescription(vps, sps, pps) {
  return {
    lengthSizeMinusOne: 3,
    nalu_arrays: [
      [{ data: vps }],
      [{ data: sps }],
      [{ data: pps }],
    ],
  };
}

export function collectHevcParameters(data, previous = {}) {
  const params = { ...previous };
  for (const nalu of splitAvcc(data)) {
    const type = hevcNaluType(nalu);
    if (type === 32) params.vps = nalu;
    else if (type === 33) params.sps = nalu;
    else if (type === 34) params.pps = nalu;
  }
  return params;
}

export function makeAvcC(sps, pps) {
  const avcC = new Uint8Array(11 + sps.length + pps.length);
  let offset = 0;
  avcC[offset++] = 1;
  avcC[offset++] = sps[1];
  avcC[offset++] = sps[2];
  avcC[offset++] = sps[3];
  avcC[offset++] = 0xff;
  avcC[offset++] = 0xe1;
  avcC[offset++] = (sps.length >> 8) & 0xff;
  avcC[offset++] = sps.length & 0xff;
  avcC.set(sps, offset);
  offset += sps.length;
  avcC[offset++] = 1;
  avcC[offset++] = (pps.length >> 8) & 0xff;
  avcC[offset++] = pps.length & 0xff;
  avcC.set(pps, offset);
  return avcC;
}

class StreamReader {
  constructor(readable) {
    this.reader = readable.getReader();
    this.buffer = new Uint8Array(0);
  }

  async readBytes(length) {
    while (this.buffer.length < length) {
      const { value, done } = await this.reader.read();
      if (done) throw new Error('MOQT stream kết thúc sớm');
      this.buffer = concat(this.buffer, value);
    }
    const output = this.buffer.slice(0, length);
    this.buffer = this.buffer.slice(length);
    return output;
  }

  async readU16() {
    const bytes = await this.readBytes(2);
    return (bytes[0] << 8) | bytes[1];
  }

  async readVarint() {
    const first = (await this.readBytes(1))[0];
    let size = 1;
    let value;
    if ((first & 0x80) === 0) return BigInt(first);
    if ((first & 0xc0) === 0x80) {
      size = 2;
      value = BigInt(first & 0x3f);
    } else if ((first & 0xe0) === 0xc0) {
      size = 3;
      value = BigInt(first & 0x1f);
    } else if ((first & 0xf0) === 0xe0) {
      size = 4;
      value = BigInt(first & 0x0f);
    } else {
      throw new Error('MOQT varint lớn hơn 4 byte chưa được hỗ trợ');
    }
    const rest = await this.readBytes(size - 1);
    for (const byte of rest) value = (value << 8n) | BigInt(byte);
    return value;
  }
}

export function parseMoqUrl(input) {
  const pageUrl = new URL(input);
  const user = decodeURIComponent(pageUrl.username);
  const pass = decodeURIComponent(pageUrl.password);
  pageUrl.username = '';
  pageUrl.password = '';
  if (!pageUrl.pathname.endsWith('/')) pageUrl.pathname += '/';
  return {
    pageUrl,
    fingerprintUrl: new URL('fingerprint', pageUrl),
    transportUrl: new URL('moq' + pageUrl.search, pageUrl),
    user,
    pass,
  };
}

export function isMoqUrl(input) {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' &&
      !/\.(?:m3u8|mp4)$/i.test(url.pathname) &&
      /:8892$/.test(url.host);
  } catch (_) {
    return false;
  }
}

export class MoqPlayer {
  constructor({
    canvas,
    decoder,
    renderer,
    fetchImpl,
    WebTransportClass,
    VideoDecoderClass,
    streamingHevcDecoder = null,
    sleep,
    targetFps = 25,
    log = () => {},
  }) {
    this.canvas = canvas;
    this.decoder = decoder;
    this.renderer = renderer;
    this.fetch = fetchImpl;
    this.WebTransportClass = WebTransportClass;
    this.VideoDecoderClass = VideoDecoderClass;
    this.streamingHevcDecoder = streamingHevcDecoder;
    this.sleep = sleep;
    this.targetFps = targetFps;
    this.log = log;
    this.transport = null;
    this.videoDecoder = null;
    this.stopped = true;
    this.paused = false;
    this.error = null;
    this.codec = null;
    this.uniQueue = [];
    this.uniWaiters = [];
    this.hevcParams = {};
    this.hevcGop = [];
    this.hevcIndex = 0;
    this.hevcStarted = false;
    this.streamingFailed = false;
    this.streamingDropUntilKeyframe = false;
    this.decodeChain = Promise.resolve();
  }

  isSupported() {
    return Boolean(this.WebTransportClass);
  }

  async play(input) {
    if (!this.isSupported()) throw new Error('Trình duyệt không hỗ trợ WebTransport');
    this.stop();
    this.stopped = false;
    this.error = null;
    const parsed = parseMoqUrl(input);
    const fingerprintText = await this.fetchFingerprint(parsed);
    const fingerprint = this.parseFingerprint(fingerprintText);
    this.transport = new this.WebTransportClass(parsed.transportUrl.href, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: fingerprint.buffer }],
      protocols: ['moqt-18'],
    });
    await this.transport.ready;
    this.acceptUniStreams();
    await this.setup();
    const catalog = await this.subscribeCatalog(parsed);
    const track = catalog.tracks?.find(item => /^(avc3|hev1)/i.test(item.codec));
    if (!track) throw new Error('Catalog MoQ không có track H264/H265');
    this.codec = track.codec;
    if (/^hev1/i.test(track.codec) && this.streamingHevcDecoder) {
      await this.streamingHevcDecoder.load();
      this.log('HEVC incremental WASM decoder sẵn sàng.');
    }
    await this.subscribeVideo(track, parsed);
    this.log('MoQ subscribed: ' + track.codec);
    this.drainVideoStreams();
    return track.codec;
  }

  async fetchFingerprint(parsed) {
    try {
      const response = await this.fetch(parsed.fingerprintUrl, {
        headers: this.authHeaders(parsed),
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error('HTTP ' + response.status);
      }
      return await response.text();
    } catch (directError) {
      this.log(
        'Không fetch trực tiếp được fingerprint (' + directError.message +
        '), thử proxy cùng origin…',
        'warn',
      );
      const response = await this.fetch('/api/moq-fingerprint', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pageUrl: parsed.pageUrl.href,
          user: parsed.user,
          pass: parsed.pass,
        }),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(
          'Không lấy được fingerprint qua proxy: HTTP ' + response.status +
          (detail ? ' — ' + detail.slice(0, 160) : ''),
        );
      }
      return await response.text();
    }
  }

  authHeaders(parsed) {
    if (!parsed.user) return {};
    return { Authorization: 'Basic ' + btoa(parsed.user + ':' + parsed.pass) };
  }

  authParams(parsed) {
    if (!parsed.user) return encodeVarint(0);
    const token = new TextEncoder().encode(
      'Basic ' + btoa(parsed.user + ':' + parsed.pass),
    );
    const structure = concat(encodeVarint(USE_VALUE), encodeVarint(0), token);
    const parameter = concat(
      encodeVarint(PARAM_AUTH_TOKEN),
      encodeVarint(structure.length),
      structure,
    );
    return concat(encodeVarint(1), parameter);
  }

  parseFingerprint(value) {
    const hex = value.trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('Fingerprint SHA-256 không hợp lệ');
    const bytes = new Uint8Array(32);
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
  }

  async acceptUniStreams() {
    try {
      const reader = this.transport.incomingUnidirectionalStreams.getReader();
      while (!this.stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        const waiter = this.uniWaiters.shift();
        if (waiter) waiter.resolve(value);
        else this.uniQueue.push(value);
      }
    } catch (error) {
      if (!this.stopped) this.error = error;
    }
  }

  nextUni() {
    if (this.uniQueue.length) return Promise.resolve(this.uniQueue.shift());
    return new Promise((resolve, reject) => this.uniWaiters.push({ resolve, reject }));
  }

  async setup() {
    const tx = await this.transport.createUnidirectionalStream();
    const writer = tx.getWriter();
    await writer.write(encodeVarint(SETUP_TYPE));
    await writer.write(new Uint8Array([0, 0]));
    writer.releaseLock();
    const reader = new StreamReader(await this.nextUni());
    if (await reader.readVarint() !== SETUP_TYPE) throw new Error('MOQT SETUP không hợp lệ');
    await reader.readBytes(await reader.readU16());
  }

  async subscribeCatalog(parsed) {
    const response = await this.subscribe(0n, '.catalog', parsed);
    if (response !== MSG_SUBSCRIBE_OK) throw new Error('Không subscribe được catalog MoQ');
    const { data } = await this.readSubgroup(await this.nextUni());
    return JSON.parse(new TextDecoder().decode(data));
  }

  async subscribeVideo(track, parsed) {
    const response = await this.subscribe(VIDEO_REQUEST_ID, track.name, parsed);
    if (response !== MSG_SUBSCRIBE_OK) throw new Error('Không subscribe được video MoQ');
  }

  async subscribe(requestId, name, parsed) {
    const bidi = await this.transport.createBidirectionalStream();
    const writer = bidi.writable.getWriter();
    const reader = new StreamReader(bidi.readable);
    const payload = concat(
      encodeVarint(requestId),
      encodeNamespace(NAMESPACE),
      encodeString(name),
      this.authParams(parsed),
    );
    await writer.write(encodeMessage(MSG_SUBSCRIBE, payload));
    writer.releaseLock();
    const type = await reader.readVarint();
    const length = await reader.readU16();
    await reader.readBytes(length);
    if (type === MSG_REQUEST_ERROR) throw new Error('MediaMTX từ chối SUBSCRIBE');
    return type;
  }

  async readSubgroup(readable) {
    const reader = new StreamReader(readable);
    const streamType = await reader.readVarint();
    if ((streamType & SUBGROUP_TYPE_MASK) !== SUBGROUP_TYPE_BITS) {
      throw new Error('MOQT stream không phải subgroup');
    }
    const withProperties = (streamType & SUBGROUP_PROPS_BIT) !== 0n;
    const trackAlias = await reader.readVarint();
    const groupId = await reader.readVarint();
    await reader.readVarint();
    if (withProperties) {
      const propertyLength = Number(await reader.readVarint());
      if (propertyLength) await reader.readBytes(propertyLength);
    }
    const length = Number(await reader.readVarint());
    if (!length) throw new Error('MOQT video object rỗng');
    const data = await reader.readBytes(length);
    await reader.readVarint();
    if (withProperties) {
      const propertyLength = Number(await reader.readVarint());
      if (propertyLength) await reader.readBytes(propertyLength);
    }
    if (await reader.readVarint() !== 0n) throw new Error('MOQT subgroup kết thúc sai');
    return { data, trackAlias, groupId };
  }

  async drainVideoStreams() {
    try {
      while (!this.stopped) {
        const subgroup = await this.readSubgroup(await this.nextUni());
        if (subgroup.trackAlias !== VIDEO_REQUEST_ID || this.paused) continue;
        if (/^avc3/i.test(this.codec)) this.decodeAvc(subgroup.data, subgroup.groupId);
        else this.queueHevc(subgroup.data);
      }
    } catch (error) {
      if (!this.stopped) this.error = error;
    }
  }

  decodeAvc(data, groupId) {
    if (!this.VideoDecoderClass) {
      throw new Error('Trình duyệt không hỗ trợ WebCodecs VideoDecoder');
    }
    const nalus = splitAvcc(data);
    let sps = null;
    let pps = null;
    let key = false;
    for (const nalu of nalus) {
      const type = nalu[0] & 0x1f;
      if (type === 5) key = true;
      else if (type === 7) sps = nalu;
      else if (type === 8) pps = nalu;
    }
    if (!this.videoDecoder) {
      this.videoDecoder = new this.VideoDecoderClass({
        output: frame => this.drawVideoFrame(frame),
        error: error => { this.error = error; },
      });
    }
    if (sps && pps) {
      this.videoDecoder.configure({
        codec: this.codec,
        optimizeForLatency: true,
        description: makeAvcC(sps, pps),
      });
    }
    if (this.videoDecoder.state !== 'configured') return;
    this.videoDecoder.decode(new EncodedVideoChunk({
      type: key ? 'key' : 'delta',
      timestamp: Number(groupId),
      data,
    }));
  }

  drawVideoFrame(frame) {
    try {
      if (this.canvas.width !== frame.displayWidth) this.canvas.width = frame.displayWidth;
      if (this.canvas.height !== frame.displayHeight) this.canvas.height = frame.displayHeight;
      this.canvas.getContext('2d').drawImage(frame, 0, 0);
    } finally {
      frame.close();
    }
  }

  queueHevc(data) {
    this.hevcParams = collectHevcParameters(data, this.hevcParams);
    const randomAccess = isHevcRandomAccess(data);

    if (this.streamingHevcDecoder && !this.streamingFailed) {
      if (!this.hevcStarted && !randomAccess) return;
      if (randomAccess && this.streamingDropUntilKeyframe) {
        this.hevcStarted = true;
        this.streamingDropUntilKeyframe = false;
        if (!this.streamingHevcDecoder.restartWithAvcc(data)) {
          this.streamingDropUntilKeyframe = true;
        } else {
          this.log('HEVC decoder bắt lại từ keyframe mới sau quá tải', 'warn');
        }
        return;
      }
      if (randomAccess) {
        this.hevcStarted = true;
        this.streamingDropUntilKeyframe = false;
      }
      if (this.streamingDropUntilKeyframe) return;
      if (!this.streamingHevcDecoder.feedAvcc(data)) {
        this.streamingDropUntilKeyframe = true;
        this.log('HEVC streaming decoder quá tải — bỏ tới keyframe kế tiếp', 'warn');
      }
      return;
    }

    if (this.streamingFailed) return;
    throw new Error('HEVC MoQ yêu cầu libavcodec streaming decoder');
  }

  handleStreamingError(error) {
    if (this.stopped || this.streamingFailed) return;
    this.streamingFailed = true;
    this.error = error;
    this.log('HEVC libavcodec streaming lỗi: ' + error.message, 'error');
    this.stop();
  }

  flushHevcGop() {
    // Kept as a compatibility no-op for callers from older cached modules.
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  getError() {
    return this.error;
  }

  stop() {
    this.stopped = true;
    if (this.transport) {
      try { this.transport.close(); } catch (_) {}
    }
    if (this.videoDecoder) {
      try { this.videoDecoder.close(); } catch (_) {}
    }
    this.streamingHevcDecoder?.reset();
    for (const waiter of this.uniWaiters) waiter.reject(new Error('Đã dừng MoQ'));
    this.transport = null;
    this.videoDecoder = null;
    this.uniQueue = [];
    this.uniWaiters = [];
    this.hevcGop = [];
    this.hevcStarted = false;
    this.streamingFailed = false;
    this.streamingDropUntilKeyframe = false;
  }
}
