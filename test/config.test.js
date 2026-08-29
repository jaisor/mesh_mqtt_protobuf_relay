import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, describe } from 'node:test';

import { DEFAULT_TOPIC_TEMPLATE, loadConfig } from '../src/config/load.js';
import { expandEnv } from '../src/config/env.js';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-relay-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function write(yaml) {
  const file = path.join(scratch, `config-${counter++}.yaml`);
  fs.writeFileSync(file, yaml);
  return file;
}

const MINIMAL = `
source:
  broker: { url: "mqtt://in.example:1883" }
  topics: [ "msh/US/2/e/+/+" ]
  keys: { "*": "AQ==" }
destination:
  broker: { url: "mqtt://out.example:1883" }
  keys: { "*": "AQ==" }
`;

describe('environment expansion', () => {
  test('substitutes variables, defaults and required markers', () => {
    const env = { SET: 'value' };
    assert.equal(expandEnv('${SET}', env), 'value');
    assert.equal(expandEnv('${MISSING:-fallback}', env), 'fallback');
    assert.equal(expandEnv('a${SET}b', env), 'avalueb');
    assert.throws(() => expandEnv('${MISSING}', env), /MISSING is not set/);
    assert.throws(() => expandEnv('${MISSING:?put it in .env}', env), /put it in .env/);
  });

  test('walks nested structures and leaves other types alone', () => {
    const env = { A: '1' };
    assert.deepEqual(expandEnv({ x: ['${A}', 2, true, null] }, env), { x: ['1', 2, true, null] });
  });

  test('$${...} escapes to a literal', () => {
    assert.equal(expandEnv('$${NOT_ENV}', {}), '${NOT_ENV}');
  });

  test('leaves a trailing $ in a regex alone', () => {
    assert.equal(expandEnv('Long$', {}), 'Long$');
  });
});

describe('config loading', () => {
  test('fills in defaults for everything optional', () => {
    const config = loadConfig(write(MINIMAL), { env: {} });
    assert.equal(config.log.level, 'info');
    assert.equal(config.source.qos, 0);
    assert.equal(config.destination.topic, DEFAULT_TOPIC_TEMPLATE);
    assert.equal(config.destination.encrypt, true);
    assert.equal(config.destination.rehashChannel, true);
    assert.equal(config.destination.retain, false);
    assert.equal(config.pipeline.size, 0);
  });

  test('carries broker credentials and tuning into mqtt options', () => {
    const config = loadConfig(write(`
source:
  broker:
    url: "mqtts://in.example:8883"
    username: user
    password: \${SECRET}
    client_id: relay-in
    keepalive: 30
    reconnect_period: 1000
  topics: [ "msh/#" ]
destination:
  broker: { url: "mqtt://out.example:1883" }
  encrypt: false
`), { env: { SECRET: 'hunter2' } });

    assert.equal(config.source.broker.options.username, 'user');
    assert.equal(config.source.broker.options.password, 'hunter2');
    assert.equal(config.source.broker.options.clientId, 'relay-in');
    assert.equal(config.source.broker.options.keepalive, 30);
    assert.equal(config.source.broker.options.reconnectPeriod, 1000);
    assert.equal(config.source.broker.options.rejectUnauthorized, true);
  });

  test('compiles the rules', () => {
    const config = loadConfig(write(`${MINIMAL}
rules:
  - name: rename
    match: { envelope.channel_id: LongFast }
    actions:
      - set: { envelope.channel_id: Relayed }
`), { env: {} });
    assert.deepEqual(config.pipeline.names, ['rename']);
  });

  test('the shipped example config is valid', () => {
    const config = loadConfig('config.example.yaml', {
      env: { SOURCE_MQTT_USER: 'u', SOURCE_MQTT_PASS: 'p' },
    });
    assert.ok(config.pipeline.size > 0);
    assert.equal(config.source.topics.length, 1);
  });
});

describe('config errors', () => {
  const rejects = (yaml, pattern, env = {}) =>
    assert.throws(() => loadConfig(write(yaml), { env }), pattern);

  test('names a missing file rather than throwing ENOENT', () => {
    assert.throws(() => loadConfig(path.join(scratch, 'nope.yaml')), /config file not found/);
  });

  test('reports malformed yaml with the file name', () => {
    rejects('source: [unclosed', /config-\d+\.yaml/);
  });

  test('requires the sections it cannot invent', () => {
    rejects('destination: { broker: { url: "mqtt://x" } }', /source: is required/);
    rejects(`source:\n  broker: { url: "mqtt://x" }\n  topics: []\ndestination:\n  broker: { url: "mqtt://y" }\n  encrypt: false`,
      /source.topics: needs at least one/);
  });

  test('catches typos in key names instead of ignoring them', () => {
    rejects(MINIMAL.replace('topics:', 'topic:'), /source: unknown key\(s\) topic/);
    rejects(`${MINIMAL}\nlog: { levl: info }`, /log: unknown key\(s\) levl/);
    rejects(`${MINIMAL}\nrulez: []`, /config: unknown key\(s\) rulez/);
  });

  test('validates broker urls', () => {
    rejects(MINIMAL.replace('mqtt://in.example:1883', 'not a url'), /source.broker.url: is not a valid URL/);
    rejects(MINIMAL.replace('mqtt://in.example:1883', 'http://in.example'), /unsupported scheme/);
  });

  test('validates ranges and types', () => {
    rejects(MINIMAL.replace('topics: [ "msh/US/2/e/+/+" ]', 'topics: [ "msh/#" ]\n  qos: 9'),
      /source.qos: must be an integer between 0 and 2/);
    rejects(MINIMAL.replace('topics: [ "msh/US/2/e/+/+" ]', 'topics: [ 42 ]'),
      /source.topics\[0\]: must be a string/);
    rejects(MINIMAL.replace('keys: { "*": "AQ==" }\ndestination', 'keys: { "*": "AQ==" }\n  try_all_keys: yes please\ndestination'),
      /try_all_keys: must be true or false/);
  });

  test('reports duplicate yaml keys instead of taking the last one', () => {
    rejects(`${MINIMAL}\nsource:\n  topics: [ "other/#" ]\n`, /Map keys must be unique/);
  });

  test('rejects a bad channel key with the channel name', () => {
    rejects(MINIMAL.replace('"*": "AQ=="', 'Private: "!!!not base64!!!"'), /key "Private"/);
  });

  test('will not silently publish in the clear when keys are missing', () => {
    rejects(`
source:
  broker: { url: "mqtt://in:1883" }
  topics: [ "msh/#" ]
destination:
  broker: { url: "mqtt://out:1883" }
`, /destination.encrypt is on but no keys/);
  });

  test('rejects a destination topic with an unknown filter', () => {
    rejects(`${MINIMAL}`.replace('destination:', 'destination:\n  topic: "a/{{ envelope.channel_id | bogus }}"'),
      /unknown template filter "bogus"/);
  });
});
