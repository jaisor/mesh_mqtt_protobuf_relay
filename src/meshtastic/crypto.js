import crypto from 'node:crypto';

/**
 * Meshtastic channel payload encryption.
 *
 * Packets on `msh/<region>/2/e/...` carry a MeshPacket whose `encrypted` field is
 * the channel Data message run through AES-CTR. The key is the channel PSK and the
 * 16 byte counter block is derived from the packet id and the sending node:
 *
 *   bytes  0..7  packet id   (uint64 little endian)
 *   bytes  8..11 from node   (uint32 little endian)
 *   bytes 12..15 extra nonce (uint32 little endian, 0 unless the packet sets one)
 *
 * This mirrors CryptoEngine::initNonce in the firmware.
 */

/** The `AQ==` / "default" channel key every stock Meshtastic device ships with. */
export const DEFAULT_PSK = Buffer.from([
  0xd4, 0xf1, 0xbb, 0x3a, 0x20, 0x29, 0x07, 0x59,
  0xf0, 0xbc, 0xff, 0xab, 0xcf, 0x4e, 0x69, 0x01,
]);

/** PSKs of exactly one byte are shorthand for "default key, last byte bumped by N-1". */
function expandShorthand(byte) {
  if (byte === 0) return null; // 0x00 means "no encryption"
  const key = Buffer.from(DEFAULT_PSK);
  key[key.length - 1] = (key[key.length - 1] + byte - 1) & 0xff;
  return key;
}

/**
 * Normalise a PSK from config into raw key bytes.
 * Accepts base64 (the form the Meshtastic apps show), `0x`-prefixed hex, or the
 * literal strings `default` / `none`.
 */
export function parseKey(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;

  const text = String(value).trim();
  if (text === '' || text.toLowerCase() === 'none') return null;
  if (text.toLowerCase() === 'default') return Buffer.from(DEFAULT_PSK);

  let raw;
  if (/^0x[0-9a-f]+$/i.test(text)) {
    const hex = text.slice(2);
    if (hex.length % 2 !== 0) throw new Error(`hex key has an odd number of digits: ${text}`);
    raw = Buffer.from(hex, 'hex');
  } else {
    raw = Buffer.from(text, 'base64');
    // Buffer.from(..., 'base64') silently drops junk, so re-encode to confirm.
    if (raw.toString('base64').replace(/=+$/, '') !== text.replace(/=+$/, '')) {
      throw new Error(`key is not valid base64 or 0x-hex: ${text}`);
    }
  }

  if (raw.length === 1) return expandShorthand(raw[0]);
  if (raw.length !== 16 && raw.length !== 32) {
    throw new Error(`key must be 1, 16 or 32 bytes after decoding, got ${raw.length}`);
  }
  return raw;
}

function nonceFor(packetId, fromNode, extraNonce = 0) {
  const nonce = Buffer.alloc(16);
  nonce.writeBigUInt64LE(BigInt(packetId >>> 0), 0);
  nonce.writeUInt32LE(fromNode >>> 0, 8);
  nonce.writeUInt32LE(extraNonce >>> 0, 12);
  return nonce;
}

function cipherName(key) {
  return key.length === 32 ? 'aes-256-ctr' : 'aes-128-ctr';
}

function xcrypt(key, packetId, fromNode, bytes, extraNonce) {
  const cipher = crypto.createCipheriv(cipherName(key), key, nonceFor(packetId, fromNode, extraNonce));
  return Buffer.concat([cipher.update(Buffer.from(bytes)), cipher.final()]);
}

/** AES-CTR is symmetric, so decrypt and encrypt are the same transform. */
export function decrypt(key, packetId, fromNode, ciphertext, extraNonce = 0) {
  return xcrypt(key, packetId, fromNode, ciphertext, extraNonce);
}

export function encrypt(key, packetId, fromNode, plaintext, extraNonce = 0) {
  return xcrypt(key, packetId, fromNode, plaintext, extraNonce);
}
