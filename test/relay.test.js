import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { Mesh, Mqtt } from '@meshtastic/protobufs';
import { loadConfig } from '../src/config.js';
import { applyRewrites, rewritePacketBuffer } from '../src/relay.js';

test('loadConfig normalizes topics and direct rewrites', () => {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-relay-'));
  const configPath = path.join(tempDirectory, 'config.yaml');

  fs.writeFileSync(
    configPath,
    `source:\n  url: mqtt://source-broker\n  topic: msh/source\ndestination:\n  url: mqtt://destination-broker\n  topics:\n    - msh/destination\nmessageType: serviceEnvelope\nrewrites:\n  channelId: rewritten\n  packet.from: 123\n`,
  );

  const config = loadConfig(configPath);

  assert.deepEqual(config.source.topics, ['msh/source']);
  assert.deepEqual(config.destination.topics, ['msh/destination']);
  assert.equal(config.messageType, 'serviceEnvelope');
  assert.deepEqual(config.rewrites, {
    set: {
      channelId: 'rewritten',
      'packet.from': 123,
    },
    delete: [],
  });
});

test('applyRewrites supports set and delete paths', () => {
  const message = {
    packet: {
      from: 1,
      to: 2,
    },
  };

  applyRewrites(message, {
    set: {
      'packet.from': 42,
      gatewayId: 'gateway-1',
    },
    delete: ['packet.to'],
  });

  assert.deepEqual(message, {
    packet: {
      from: 42,
    },
    gatewayId: 'gateway-1',
  });
});

test('rewritePacketBuffer rewrites protobuf service envelope payloads', () => {
  const original = create(Mqtt.ServiceEnvelopeSchema, {
    channelId: 'source-channel',
    gatewayId: 'source-gateway',
    packet: create(Mesh.MeshPacketSchema, {
      from: 100,
      to: 200,
      id: 300,
      hopLimit: 1,
    }),
  });

  const rewrittenBytes = rewritePacketBuffer(
    toBinary(Mqtt.ServiceEnvelopeSchema, original),
    'serviceEnvelope',
    {
      set: {
        channelId: 'destination-channel',
        gatewayId: 'destination-gateway',
        'packet.from': 999,
        'packet.hopLimit': 5,
      },
      delete: [],
    },
  );

  const rewritten = fromBinary(Mqtt.ServiceEnvelopeSchema, rewrittenBytes);

  assert.equal(rewritten.channelId, 'destination-channel');
  assert.equal(rewritten.gatewayId, 'destination-gateway');
  assert.equal(rewritten.packet?.from, 999);
  assert.equal(rewritten.packet?.to, 200);
  assert.equal(rewritten.packet?.hopLimit, 5);
});
