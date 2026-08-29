import { Mesh, Mqtt, Portnums } from '@meshtastic/protobufs';
import { create, toBinary } from '@bufbuild/protobuf';

import { encrypt, parseKey } from './crypto.js';
import { channelHash } from './packet.js';
import { payloadSpec } from './portnums.js';

export const DEFAULT_KEY = parseKey('AQ==');

/** Builds a ServiceEnvelope the way a real Meshtastic gateway would publish one. */
export function buildEnvelope({
  channelId = 'LongFast',
  gatewayId = '!a1b2c3d4',
  from = 0x11223344,
  to = 0xffffffff,
  id = 0x0badf00d,
  hopLimit = 3,
  rxSnr = 5.25,
  rxTime = 1700000000,
  portnum = Portnums.PortNum.POSITION_APP,
  payload = { latitudeI: 377749000, longitudeI: -1224194000, altitude: 30, precisionBits: 32 },
  key = DEFAULT_KEY,
} = {}) {
  const spec = payloadSpec(portnum);
  const payloadBytes = spec.kind === 'text'
    ? Buffer.from(String(payload.text ?? ''), 'utf8')
    : Buffer.from(toBinary(spec.schema, create(spec.schema, payload)));

  const data = create(Mesh.DataSchema, { portnum, payload: payloadBytes });
  const packet = create(Mesh.MeshPacketSchema, {
    from, to, id, hopLimit, hopStart: hopLimit, rxSnr, rxTime, viaMqtt: true,
    channel: key ? channelHash(channelId, key) : 0,
  });

  if (key) {
    const plaintext = toBinary(Mesh.DataSchema, data);
    packet.payloadVariant = {
      case: 'encrypted',
      value: new Uint8Array(encrypt(key, id, from, plaintext)),
    };
  } else {
    packet.payloadVariant = { case: 'decoded', value: data };
  }

  const envelope = create(Mqtt.ServiceEnvelopeSchema, { channelId, gatewayId, packet });
  return Buffer.from(toBinary(Mqtt.ServiceEnvelopeSchema, envelope));
}

export const topicFor = (channel = 'LongFast', gateway = '!a1b2c3d4', region = 'US') =>
  `msh/${region}/2/e/${channel}/${gateway}`;
