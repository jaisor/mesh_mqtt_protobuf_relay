import assert from 'node:assert/strict';
import { test, describe } from 'node:test';

import { DEFAULT_PSK, decrypt, encrypt, parseKey } from '../src/meshtastic/crypto.js';
import { Keyring } from '../src/meshtastic/keyring.js';
import { channelHash, decodePacket, encodePacket } from '../src/meshtastic/packet.js';
import { toPortNum } from '../src/meshtastic/portnums.js';
import { assertPublishable, hexToNodeId, nodeIdToHex, parseTopic, topicMatches } from '../src/meshtastic/topic.js';
import { buildEnvelope, topicFor } from '../src/meshtastic/sample.js';
import { Pipeline } from '../src/rules/engine.js';

const keyring = new Keyring({ keys: { '*': 'AQ==' } });

describe('channel keys', () => {
  test('AQ== is the stock default key', () => {
    assert.deepEqual(parseKey('AQ=='), DEFAULT_PSK);
    assert.deepEqual(parseKey('default'), DEFAULT_PSK);
  });

  test('a one byte psk bumps the last byte of the default key', () => {
    const key = parseKey(Buffer.from([3]).toString('base64'));
    assert.equal(key.subarray(0, 15).toString('hex'), DEFAULT_PSK.subarray(0, 15).toString('hex'));
    assert.equal(key[15], DEFAULT_PSK[15] + 2);
  });

  test('accepts 16 and 32 byte keys as base64 or hex', () => {
    assert.equal(parseKey(Buffer.alloc(32, 7).toString('base64')).length, 32);
    assert.equal(parseKey(`0x${'ab'.repeat(16)}`).length, 16);
  });

  test('treats an empty or "none" key as no encryption', () => {
    assert.equal(parseKey('none'), null);
    assert.equal(parseKey(''), null);
    assert.equal(parseKey(Buffer.from([0]).toString('base64')), null);
  });

  test('rejects junk rather than silently truncating it', () => {
    assert.throws(() => parseKey('not!base64!'), /not valid base64/);
    assert.throws(() => parseKey(Buffer.alloc(7).toString('base64')), /1, 16 or 32 bytes/);
  });
});

describe('payload encryption', () => {
  test('ctr mode round trips', () => {
    const key = parseKey('AQ==');
    const plaintext = Buffer.from('hello from the mesh');
    const ciphertext = encrypt(key, 42, 0x11223344, plaintext);
    assert.deepEqual(decrypt(key, 42, 0x11223344, ciphertext), plaintext);
  });

  test('the nonce binds the payload to its packet id and sender', () => {
    const key = parseKey('AQ==');
    const plaintext = Buffer.from('hello from the mesh');
    const ciphertext = encrypt(key, 42, 0x11223344, plaintext);
    assert.notDeepEqual(decrypt(key, 43, 0x11223344, ciphertext), plaintext);
    assert.notDeepEqual(decrypt(key, 42, 0x11223345, ciphertext), plaintext);
  });
});

describe('keyring', () => {
  test('prefers the channel key, then the fallback', () => {
    const ring = new Keyring({ keys: { '*': 'AQ==', Private: Buffer.alloc(16, 9).toString('base64') } });
    assert.deepEqual(ring.keyFor('Private'), Buffer.alloc(16, 9));
    assert.deepEqual(ring.keyFor('Unknown'), DEFAULT_PSK);
    assert.deepEqual(ring.candidatesFor('Private').map((c) => c.name), ['Private', '*']);
  });

  test('try_all_keys adds the remaining keys as candidates', () => {
    const keys = { A: Buffer.alloc(16, 1).toString('base64'), B: Buffer.alloc(16, 2).toString('base64') };
    assert.deepEqual(new Keyring({ keys }).candidatesFor('C'), []);
    assert.deepEqual(new Keyring({ keys, tryAll: true }).candidatesFor('C').map((c) => c.name), ['A', 'B']);
  });
});

describe('topics', () => {
  test('parses a Meshtastic topic with a multi segment root', () => {
    assert.deepEqual(parseTopic('msh/US/CA/2/e/LongFast/!a1b2c3d4'), {
      raw: 'msh/US/CA/2/e/LongFast/!a1b2c3d4',
      root: 'msh/US/CA',
      version: '2',
      type: 'e',
      channel: 'LongFast',
      gateway: '!a1b2c3d4',
    });
  });

  test('leaves non-Meshtastic topics unparsed rather than guessing', () => {
    assert.equal(parseTopic('some/other/topic').channel, null);
  });

  test('matches wildcard subscriptions', () => {
    assert.ok(topicMatches('msh/+/2/e/+/+', 'msh/US/2/e/LongFast/!a1'));
    assert.ok(topicMatches('msh/#', 'msh/US/CA/2/e/x/!y'));
    assert.ok(!topicMatches('msh/+/2/e/+/+', 'msh/US/CA/2/e/x/!y'));
  });

  test('refuses to publish to wildcards or empty levels', () => {
    assert.throws(() => assertPublishable('msh/+/x'), /wildcards/);
    assert.throws(() => assertPublishable('msh//x'), /empty level/);
    assert.equal(assertPublishable('msh/US/2/e/A/!b'), 'msh/US/2/e/A/!b');
  });

  test('converts node numbers to and from their ! form', () => {
    assert.equal(nodeIdToHex(0x11223344), '!11223344');
    assert.equal(nodeIdToHex(0xff), '!000000ff');
    assert.equal(hexToNodeId('!11223344'), 0x11223344);
  });
});

describe('packet codec', () => {
  test('decodes an encrypted position packet', () => {
    const { ok, view } = decodePacket({ topic: topicFor(), message: buildEnvelope(), keyring });
    assert.ok(ok);
    assert.equal(view.envelope.channelId, 'LongFast');
    assert.equal(view.data.portnum, 'POSITION_APP');
    assert.equal(view.payload.latitudeI, 377749000);
    assert.deepEqual(
      { encrypted: view.meta.encrypted, decrypted: view.meta.decrypted, type: view.meta.payloadType },
      { encrypted: true, decrypted: true, type: 'Position' },
    );
  });

  test('re-encoding an untouched packet reproduces the original bytes', () => {
    const message = buildEnvelope();
    const { view } = decodePacket({ topic: topicFor(), message, keyring });
    const encoded = encodePacket(view, { encrypt: true, keyring, rehashChannel: true });
    assert.deepEqual(encoded, message);
  });

  test('a removed field is absent from the re-encoded packet, not zeroed', () => {
    const { view } = decodePacket({ topic: topicFor(), message: buildEnvelope(), keyring });
    delete view.payload.latitudeI;
    const again = decodePacket({
      topic: topicFor(),
      message: encodePacket(view, { encrypt: true, keyring }),
      keyring,
    });
    assert.ok(!('latitudeI' in again.view.payload));
    assert.equal(again.view.payload.longitudeI, -1224194000);
  });

  test('publishes in the clear when encryption is off', () => {
    const { view } = decodePacket({ topic: topicFor(), message: buildEnvelope(), keyring });
    const plain = decodePacket({
      topic: topicFor(),
      message: encodePacket(view, { encrypt: false }),
      keyring: null,
    });
    assert.equal(plain.view.meta.encrypted, false);
    assert.equal(plain.view.payload.altitude, 30);
  });

  test('relays a packet it cannot decrypt without corrupting it', () => {
    const message = buildEnvelope({ channelId: 'Private', key: Buffer.alloc(16, 9) });
    const { view } = decodePacket({ topic: topicFor('Private'), message, keyring });
    assert.equal(view.meta.decrypted, false);
    assert.equal(view.meta.reason, 'no matching key');
    assert.equal(view.data, null);
    assert.deepEqual(encodePacket(view, { encrypt: true, keyring }), message);
  });

  test('rewrites the envelope of a packet it cannot decrypt', () => {
    const message = buildEnvelope({ channelId: 'Private', key: Buffer.alloc(16, 9) });
    const { view } = decodePacket({ topic: topicFor('Private'), message, keyring });
    view.envelope.channelId = 'Renamed';
    const again = decodePacket({ topic: topicFor('Renamed'), message: encodePacket(view, {}), keyring });
    assert.equal(again.view.envelope.channelId, 'Renamed');
    assert.equal(again.view.meta.encrypted, true);
  });

  test('rejects anything that is not a ServiceEnvelope', () => {
    const result = decodePacket({ topic: 'x', message: Buffer.from('plain text'), keyring });
    assert.equal(result.ok, false);
    assert.match(result.reason, /ServiceEnvelope/);
  });

  test('round trips a text message payload', () => {
    const message = buildEnvelope({
      portnum: toPortNum('TEXT_MESSAGE_APP'),
      payload: { text: 'hello there' },
    });
    const { view } = decodePacket({ topic: topicFor(), message, keyring });
    assert.equal(view.payload.text, 'hello there');
    view.payload.text = 'rewritten';
    const again = decodePacket({ topic: topicFor(), message: encodePacket(view, { encrypt: true, keyring }), keyring });
    assert.equal(again.view.payload.text, 'rewritten');
  });

  test('rehashing keeps MeshPacket.channel consistent with the new name', () => {
    const { view } = decodePacket({ topic: topicFor(), message: buildEnvelope(), keyring });
    view.envelope.channelId = 'Relayed';
    const again = decodePacket({
      topic: topicFor('Relayed'),
      message: encodePacket(view, { encrypt: true, keyring, rehashChannel: true }),
      keyring,
    });
    assert.equal(again.view.packet.channel, channelHash('Relayed', DEFAULT_PSK));
  });
});

describe('rewrites that cannot be encoded', () => {
  /** Runs `rules` over a packet of `port` and returns whatever encoding threw. */
  function encodeAfter(rules, port, payload = {}) {
    const message = buildEnvelope({ portnum: toPortNum(port), payload });
    const { view } = decodePacket({ topic: topicFor(), message, keyring });
    const result = new Pipeline(rules).run(view);
    return () => encodePacket(result.view, { encrypt: true, keyring, writes: result.writes });
  }

  const setting = (path, value = 12) => [{ name: 'blur', actions: [{ set: { [path]: value } }] }];

  test('names the rule, the port and the field a set could not land on', () => {
    assert.throws(encodeAfter(setting('payload.precision_bits'), 'TELEMETRY_APP', { time: 1 }), {
      message: /rule "blur" set payload\.precision_bits, but meshtastic\.Telemetry \(TELEMETRY_APP\) has no such field/,
    });
  });

  test('lists the fields the message does have', () => {
    assert.throws(encodeAfter(setting('payload.precision_bits'), 'TELEMETRY_APP', { time: 1 }), {
      message: /It has: time, device_metrics, .*traffic_management_stats/,
    });
  });

  test('catches the same mistake at the packet and data levels', () => {
    assert.throws(encodeAfter(setting('packet.hop_limt', 3), 'POSITION_APP'), {
      message: /rule "blur" set packet\.hop_limt, but meshtastic\.MeshPacket has no such field/,
    });
    assert.throws(encodeAfter(setting('data.want_respons', true), 'POSITION_APP'), {
      message: /rule "blur" set data\.want_respons, but meshtastic\.Data has no such field/,
    });
  });

  test('falls back to naming the path when no rule is responsible', () => {
    const { view } = decodePacket({ topic: topicFor(), message: buildEnvelope(), keyring });
    view.payload.notAField = 1;
    assert.throws(() => encodePacket(view, { encrypt: true, keyring }), {
      message: /meshtastic\.Position \(POSITION_APP\) has no field "payload\.notAField"/,
    });
  });

  test('accepts either spelling of a field that does exist', () => {
    const rules = [{ name: 'blur', actions: [{ set: { 'payload.precision_bits': 12, 'payload.groundSpeed': 3 } }] }];
    assert.doesNotThrow(encodeAfter(rules, 'POSITION_APP'));
  });

  test('a set that only fills the view, like meta, is not treated as a field', () => {
    assert.doesNotThrow(encodeAfter(setting('meta.note', 'seen'), 'POSITION_APP'));
  });
});
