import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test, describe } from 'node:test';

import { Aedes } from 'aedes';
import mqtt from 'mqtt';

import { loadConfig } from '../src/config/load.js';
import { createLogger } from '../src/log.js';
import { decodePacket } from '../src/meshtastic/packet.js';
import { buildEnvelope, topicFor } from '../src/meshtastic/sample.js';
import { Keyring } from '../src/meshtastic/keyring.js';
import { Relay } from '../src/relay.js';

/**
 * End to end: a real broker, the real relay, and a real subscriber. Source and
 * destination are the same broker on different topic trees, which is enough to
 * prove the whole path without two servers.
 */

const silent = createLogger({ level: 'error' });
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-relay-e2e-'));

let broker;
let server;
let port;
let relay;
let subscriber;

const CONFIG = (p) => `
log: { level: error }
source:
  broker: { url: "mqtt://127.0.0.1:${p}", client_id: relay-in }
  topics: [ "msh/US/2/e/+/+" ]
  keys: { "*": "AQ==" }
destination:
  broker: { url: "mqtt://127.0.0.1:${p}", client_id: relay-out }
  topic: "relayed/{{ envelope.channel_id }}/{{ envelope.gateway_id }}"
  keys: { "*": "AQ==" }
rules:
  - name: rename channel
    match: { envelope.channel_id: LongFast }
    actions:
      - set: { envelope.channel_id: Relayed }
  - name: blur position
    match: { data.portnum: POSITION_APP }
    actions:
      - round: { payload.latitude_i: 1000000, payload.longitude_i: 1000000 }
      - remove: [ payload.altitude ]
      - set: { payload.precision_bits: 12 }
  - name: drop admin
    match: { data.portnum: ADMIN_APP }
    actions:
      - drop: true
`;

before(async () => {
  broker = await Aedes.createBroker();
  server = net.createServer(broker.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  fs.writeFileSync(path.join(scratch, 'config.yaml'), CONFIG(port));
  relay = new Relay(loadConfig(path.join(scratch, 'config.yaml'), { env: {} }), { log: silent });
  await relay.start();

  subscriber = await mqtt.connectAsync(`mqtt://127.0.0.1:${port}`, { clientId: 'watcher' });
  await subscriber.subscribeAsync('relayed/#');
});

after(async () => {
  await subscriber?.endAsync();
  await relay?.stop();
  await new Promise((resolve) => broker.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** Publishes on the source tree and waits for whatever lands on `relayed/#`. */
function relayOne(message, topic = topicFor(), timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscriber.removeListener('message', onMessage);
      reject(new Error('nothing was relayed within the timeout'));
    }, timeoutMs);

    const onMessage = (outTopic, payload) => {
      clearTimeout(timer);
      subscriber.removeListener('message', onMessage);
      resolve({ topic: outTopic, payload });
    };
    subscriber.on('message', onMessage);
    subscriber.publish(topic, message, (error) => {
      if (error) reject(error);
    });
  });
}

/** Asserts nothing arrives, for the packets the rules are meant to swallow. */
async function expectNothing(message, topic = topicFor()) {
  await assert.rejects(() => relayOne(message, topic, 400), /within the timeout/);
}

describe('relay end to end', () => {
  const keyring = new Keyring({ keys: { '*': 'AQ==' } });

  test('rewrites a position packet and republishes it', async () => {
    const before = relay.stats.published;
    const { topic, payload } = await relayOne(buildEnvelope());

    assert.equal(topic, 'relayed/Relayed/!a1b2c3d4');

    const { ok, view } = decodePacket({ topic, message: payload, keyring });
    assert.ok(ok);
    assert.equal(view.envelope.channelId, 'Relayed');
    assert.equal(view.data.portnum, 'POSITION_APP');
    assert.equal(view.payload.latitudeI, 378000000);
    assert.equal(view.payload.precisionBits, 12);
    assert.ok(!('altitude' in view.payload));
    assert.equal(relay.stats.published, before + 1);
  });

  test('the relayed packet is still encrypted on the wire', async () => {
    const { payload } = await relayOne(buildEnvelope());
    // The plaintext latitude would appear as sfixed32 bytes; encrypted it must not.
    const raw = decodePacket({ topic: 'x', message: payload, keyring: null });
    assert.equal(raw.view.meta.encrypted, true);
    assert.equal(raw.view.meta.decrypted, false);
  });

  test('drops the packets the rules say to drop', async () => {
    const before = relay.stats.dropped;
    await expectNothing(buildEnvelope({ portnum: 6 /* ADMIN_APP */, payload: {} }));
    assert.equal(relay.stats.dropped, before + 1);
  });

  test('ignores non-protobuf traffic on the source topics', async () => {
    const before = relay.stats.unparseable;
    await expectNothing(Buffer.from('this is not a protobuf'));
    assert.equal(relay.stats.unparseable, before + 1);
  });

  test('forwards a packet it cannot decrypt without mangling it', async () => {
    const message = buildEnvelope({ channelId: 'Private', key: Buffer.alloc(16, 9) });
    const { topic, payload } = await relayOne(message, topicFor('Private'));

    assert.equal(topic, 'relayed/Private/!a1b2c3d4');
    assert.deepEqual(payload, message);
  });
});
