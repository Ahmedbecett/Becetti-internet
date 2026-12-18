/**
 * FUNP link-layer framing.
 *
 * Frame layout (big-endian):
 *
 *   0   4   magic  "FUNP" (0x46 0x55 0x4E 0x50)
 *   4   1   version (1)
 *   5   1   type    (FrameType)
 *   6   1   flags   (FrameFlag bits)
 *   7   2   reserved (0)
 *   9   4   payload length (uint32)
 *   13  N   payload (UTF-8 JSON, optionally gzip-compressed when GZIP flag set)
 */
import zlib from 'node:zlib';
import {
  FRAME_MAGIC,
  FRAME_HEADER_SIZE,
  FrameFlag,
  PROTOCOL_VERSION,
  MAX_FRAME_PAYLOAD,
} from './constants.mjs';

export class FrameError extends Error {}

export function encodeFrame(type, payload, { gzip = false, maxPayload = MAX_FRAME_PAYLOAD } = {}) {
  let body;
  if (payload === undefined || payload === null) {
    body = Buffer.alloc(0);
  } else if (Buffer.isBuffer(payload)) {
    body = payload;
  } else if (typeof payload === 'string') {
    body = Buffer.from(payload, 'utf8');
  } else {
    body = Buffer.from(JSON.stringify(payload), 'utf8');
  }

  let flags = 0;
  if (gzip && body.length > 256) {
    const z = zlib.gzipSync(body);
    if (z.length < body.length) {
      body = z;
      flags |= FrameFlag.GZIP;
    }
  }
  if (body.length > maxPayload) {
    throw new FrameError(`frame payload too large: ${body.length} > ${maxPayload}`);
  }
  const header = Buffer.alloc(FRAME_HEADER_SIZE);
  FRAME_MAGIC.copy(header, 0);
  header.writeUInt8(PROTOCOL_VERSION, 4);
  header.writeUInt8(type & 0xff, 5);
  header.writeUInt8(flags, 6);
  header.writeUInt16BE(0, 7);
  header.writeUInt32BE(body.length, 9);
  return Buffer.concat([header, body]);
}

/**
 * Incremental frame decoder for a byte stream.
 * Feed arbitrary chunks; complete frames are returned in order.
 */
export class FrameDecoder {
  constructor({ maxPayload = MAX_FRAME_PAYLOAD } = {}) {
    this.buffer = Buffer.alloc(0);
    this.maxPayload = maxPayload;
    this.framesDecoded = 0;
    this.bytesIn = 0;
  }

  /** @param {Buffer} chunk @returns {Array<{type:number, flags:number, payload:any}>} */
  push(chunk) {
    this.bytesIn += chunk.length;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const out = [];
    for (;;) {
      if (this.buffer.length < FRAME_HEADER_SIZE) break;
      if (!this.buffer.subarray(0, 4).equals(FRAME_MAGIC)) {
        throw new FrameError('bad frame magic');
      }
      const version = this.buffer.readUInt8(4);
      if (version !== PROTOCOL_VERSION) {
        throw new FrameError(`unsupported frame version ${version}`);
      }
      const type = this.buffer.readUInt8(5);
      const flags = this.buffer.readUInt8(6);
      const len = this.buffer.readUInt32BE(9);
      if (len > this.maxPayload) {
        throw new FrameError(`frame too large: ${len}`);
      }
      if (this.buffer.length < FRAME_HEADER_SIZE + len) break;
      let payload = this.buffer.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + len);
      this.buffer = this.buffer.subarray(FRAME_HEADER_SIZE + len);
      if (flags & FrameFlag.GZIP) {
        try {
          payload = zlib.gunzipSync(payload);
        } catch {
          throw new FrameError('gzip payload corrupted');
        }
      } else {
        payload = Buffer.from(payload);
      }
      let parsed = null;
      if (payload.length) {
        try {
          parsed = JSON.parse(payload.toString('utf8'));
        } catch {
          throw new FrameError('frame payload is not valid JSON');
        }
      }
      out.push({ type, flags, payload: parsed, rawLength: payload.length });
      this.framesDecoded++;
    }
    return out;
  }
}

/**
 * Length-prefixed binary framing, used for the pre-handshake Noise messages
 * and for Noise transport messages (which are ciphertext, not JSON).
 *
 *   u32 BE length | body
 */
export function encodeLP(body) {
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

/** Incremental decoder for length-prefixed messages. */
export class LPDecoder {
  constructor({ maxLength = MAX_FRAME_PAYLOAD + 1024, onTruncated } = {}) {
    this.buffer = Buffer.alloc(0);
    this.maxLength = maxLength;
    this.onTruncated = onTruncated;
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const out = [];
    for (;;) {
      if (this.buffer.length < 4) break;
      const len = this.buffer.readUInt32BE(0);
      if (len > this.maxLength) {
        if (this.onTruncated) this.onTruncated(len);
        throw new FrameError(`length-prefixed message too large: ${len}`);
      }
      if (this.buffer.length < 4 + len) break;
      out.push(this.buffer.subarray(4, 4 + len));
      this.buffer = this.buffer.subarray(4 + len);
    }
    return out;
  }
}
