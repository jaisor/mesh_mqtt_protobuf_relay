import { Mesh, Mqtt } from '@meshtastic/protobufs';
import { create, fromBinary, fromJson, toBinary, toJson } from '@bufbuild/protobuf';

import { decrypt, encrypt } from './crypto.js';
import { payloadSpec, portNumName, toPortNum } from './portnums.js';
import { parseTopic } from './topic.js';

const JSON_OUT = { alwaysEmitImplicit: false, enumAsInteger: false };

/**
 * The editable form of a packet that rules operate on.
 *
 * Everything is plain JSON so config paths (`payload.latitude_i`) reach real
 * fields and a rule can add fields that were never in the original packet. The
 * protobuf messages are rebuilt from this view on the way out.
 *
 *   topic    parsed source topic         topic.channel, topic.gateway
 *   envelope ServiceEnvelope wrapper     envelope.channel_id, envelope.gateway_id
 *   packet   MeshPacket minus payload    packet.from, packet.hop_limit, packet.rx_snr
 *   data     Data header minus payload   data.portnum, data.want_response
 *   payload  decoded port payload        payload.latitude_i, payload.text
 *   meta     relay bookkeeping           meta.encrypted, meta.decrypted
 */

/** XOR of every byte, the hash Meshtastic uses to derive MeshPacket.channel. */
function xorHash(bytes) {
  let hash = 0;
  for (const byte of bytes) hash ^= byte;
  return hash & 0xff;
}

/** MeshPacket.channel is a hash of the channel name and its PSK. */
export function channelHash(name, key) {
  if (!key) return 0;
  return xorHash(Buffer.from(String(name), 'utf8')) ^ xorHash(key);
}

/**
 * Wrong-key decryption yields bytes that occasionally still parse as a Data
 * message, so require the result to look like one: a portnum we know and no
 * leftover unknown fields.
 */
function looksLikeData(message) {
  const unknown = message.$unknown;
  if (unknown && unknown.length > 0) return false;
  return portNumName(message.portnum) !== message.portnum;
}

/** Raw bytes we may need to relay verbatim, kept off the enumerable view. */
function stash(meta, name, buffer) {
  Object.defineProperty(meta, name, { value: buffer, enumerable: false, writable: true });
}

function decodePayload(portnum, bytes) {
  const spec = payloadSpec(portnum);
  if (spec.kind === 'text') {
    return { value: { text: Buffer.from(bytes).toString('utf8') }, spec };
  }
  if (spec.kind === 'message') {
    try {
      return { value: toJson(spec.schema, fromBinary(spec.schema, bytes), JSON_OUT), spec };
    } catch {
      return { value: null, spec: { kind: 'opaque', name: spec.name } };
    }
  }
  return { value: null, spec };
}

const fieldNames = new WeakMap();

/** Both spellings of every field on a schema, cached per schema. */
function knownFields(schema) {
  let names = fieldNames.get(schema);
  if (!names) {
    names = new Set();
    for (const field of schema.fields) {
      names.add(field.name);
      names.add(field.localName);
    }
    fieldNames.set(schema, names);
  }
  return names;
}

/**
 * protobuf-es rejects an unknown JSON key with a message that names neither the
 * path nor the rule that put it there. That is the usual way a rewrite goes
 * wrong — a `set` meant for one portnum's payload landing on another's, where
 * the field does not exist — so check first and say so properly.
 *
 * `context.writes` is the map the pipeline fills in as rules assign fields.
 */
function assertFieldsExist(value, schema, prefix, context = {}) {
  if (value === null || typeof value !== 'object') return value;

  const valid = knownFields(schema);
  for (const key of Object.keys(value)) {
    if (valid.has(key)) continue;

    const source = context.writes?.get(`${prefix}.${key}`);
    const at = context.portnum ? ` (${portNumName(context.portnum)})` : '';
    const subject = source
      ? `rule "${source.rule}" set ${source.path}, but ${schema.typeName}${at} has no such field`
      : `${schema.typeName}${at} has no field "${prefix}.${key}"`;
    const fields = schema.fields.map((field) => field.name).join(', ');
    throw new Error(`${subject}. It has: ${fields}`);
  }
  return value;
}

function encodePayload(payload, spec, context) {
  if (spec.kind === 'text') {
    return Buffer.from(String(payload?.text ?? ''), 'utf8');
  }
  assertFieldsExist(payload, spec.schema, 'payload', context);
  return Buffer.from(toBinary(spec.schema, fromJson(spec.schema, payload ?? {})));
}

function splitData(dataMessage) {
  const json = toJson(Mesh.DataSchema, dataMessage, JSON_OUT);
  delete json.payload;
  json.portnum = portNumName(dataMessage.portnum);
  return json;
}

/**
 * Turn a raw MQTT message into a view. Returns `{ ok: false, reason }` for
 * anything that is not a parseable ServiceEnvelope.
 */
export function decodePacket({ topic, message, keyring }) {
  let envelope;
  try {
    envelope = fromBinary(Mqtt.ServiceEnvelopeSchema, new Uint8Array(message));
  } catch (error) {
    return { ok: false, reason: `not a ServiceEnvelope: ${error.message}` };
  }
  if (!envelope.packet) return { ok: false, reason: 'ServiceEnvelope has no packet' };

  const packetJson = toJson(Mesh.MeshPacketSchema, envelope.packet, JSON_OUT);
  delete packetJson.decoded;
  delete packetJson.encrypted;

  const view = {
    topic: parseTopic(topic),
    envelope: { channelId: envelope.channelId, gatewayId: envelope.gatewayId },
    packet: packetJson,
    data: null,
    payload: null,
    meta: {
      encrypted: false,
      decrypted: false,
      payloadKind: 'none',
      payloadType: null,
      keyName: null,
    },
  };

  const variant = envelope.packet.payloadVariant;

  if (variant.case === 'decoded') {
    view.data = splitData(variant.value);
    const { value, spec } = decodePayload(variant.value.portnum, variant.value.payload);
    view.payload = value;
    view.meta.payloadKind = spec.kind;
    view.meta.payloadType = spec.name;
    if (spec.kind === 'opaque') stash(view.meta, 'opaquePayload', Buffer.from(variant.value.payload));
    return { ok: true, view };
  }

  if (variant.case === 'encrypted') {
    view.meta.encrypted = true;
    stash(view.meta, 'ciphertext', Buffer.from(variant.value));

    // PKI-encrypted direct messages use per-node keys the relay does not hold.
    if (envelope.packet.pkiEncrypted) {
      view.meta.reason = 'pki-encrypted';
      return { ok: true, view };
    }

    const candidates = keyring ? keyring.candidatesFor(envelope.channelId) : [];
    for (const { name, key } of candidates) {
      let data;
      try {
        const plaintext = decrypt(key, envelope.packet.id, envelope.packet.from, variant.value);
        data = fromBinary(Mesh.DataSchema, plaintext);
      } catch {
        continue;
      }
      if (!looksLikeData(data)) continue;

      view.meta.decrypted = true;
      view.meta.keyName = name;
      view.data = splitData(data);
      const { value, spec } = decodePayload(data.portnum, data.payload);
      view.payload = value;
      view.meta.payloadKind = spec.kind;
      view.meta.payloadType = spec.name;
      if (spec.kind === 'opaque') stash(view.meta, 'opaquePayload', Buffer.from(data.payload));
      return { ok: true, view };
    }

    view.meta.reason = candidates.length ? 'no matching key' : 'no keys configured';
    return { ok: true, view };
  }

  return { ok: false, reason: 'packet has no payload' };
}

/**
 * Rebuild a ServiceEnvelope from a (possibly rewritten) view.
 *
 * `output.encrypt` re-encrypts the payload for the destination. A packet that
 * arrived encrypted and could not be decrypted is relayed as the original
 * ciphertext regardless.
 */
export function encodePacket(view, output = {}) {
  const packetJson = { ...view.packet };
  delete packetJson.decoded;
  delete packetJson.encrypted;

  const writes = output.writes;
  const packet = fromJson(
    Mesh.MeshPacketSchema,
    assertFieldsExist(packetJson, Mesh.MeshPacketSchema, 'packet', { writes }),
  );
  const channelId = String(view.envelope?.channelId ?? '');

  if (view.data === null) {
    if (!view.meta?.ciphertext) throw new Error('packet has neither data nor ciphertext');
    packet.payloadVariant = { case: 'encrypted', value: new Uint8Array(view.meta.ciphertext) };
  } else {
    const portnum = toPortNum(view.data.portnum ?? 0);
    const spec = view.meta?.payloadKind === 'opaque' ? { kind: 'opaque' } : payloadSpec(portnum);
    const payloadBytes = spec.kind === 'opaque'
      ? (view.meta?.opaquePayload ?? Buffer.alloc(0))
      : encodePayload(view.payload, spec, { writes, portnum });

    const dataJson = { ...view.data, portnum };
    const data = fromJson(Mesh.DataSchema, assertFieldsExist(dataJson, Mesh.DataSchema, 'data', { writes }));
    data.payload = new Uint8Array(payloadBytes);

    const key = output.encrypt && output.keyring ? output.keyring.keyFor(channelId) : null;
    if (key) {
      const plaintext = toBinary(Mesh.DataSchema, data);
      packet.payloadVariant = {
        case: 'encrypted',
        value: new Uint8Array(encrypt(key, packet.id, packet.from, plaintext)),
      };
      if (output.rehashChannel) packet.channel = channelHash(channelId, key);
    } else {
      packet.payloadVariant = { case: 'decoded', value: data };
      if (output.rehashChannel) packet.channel = 0;
    }
  }

  const envelope = create(Mqtt.ServiceEnvelopeSchema, {
    channelId,
    gatewayId: String(view.envelope?.gatewayId ?? ''),
    packet,
  });
  return Buffer.from(toBinary(Mqtt.ServiceEnvelopeSchema, envelope));
}
