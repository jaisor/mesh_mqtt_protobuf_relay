import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

import { Keyring } from '../meshtastic/keyring.js';
import { Pipeline } from '../rules/engine.js';
import { assertValidTemplate } from '../rules/template.js';
import { expandEnv } from './env.js';

/** Rebuilds the source topic around whatever the rules left in the envelope. */
export const DEFAULT_TOPIC_TEMPLATE =
  '{{ topic.root }}/{{ topic.version }}/{{ topic.type }}/{{ envelope.channel_id }}/{{ envelope.gateway_id }}';

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function fail(where, message) {
  throw new ConfigError(`${where}: ${message}`);
}

function asObject(value, where, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(where, 'is required');
    return {};
  }
  if (typeof value !== 'object' || Array.isArray(value)) fail(where, 'must be a mapping');
  return value;
}

function known(value, where, keys) {
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length) fail(where, `unknown key(s) ${extra.join(', ')} (have: ${keys.join(', ')})`);
}

function asString(value, where, { required = false, fallback = null } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(where, 'is required');
    return fallback;
  }
  if (typeof value !== 'string') fail(where, `must be a string, got ${typeof value}`);
  return value;
}

function asBool(value, where, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') fail(where, `must be true or false, got ${JSON.stringify(value)}`);
  return value;
}

function asInt(value, where, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    fail(where, `must be an integer between ${min} and ${max}, got ${JSON.stringify(value)}`);
  }
  return n;
}

function asStringList(value, where, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(where, 'is required');
    return [];
  }
  const list = [].concat(value);
  list.forEach((item, i) => {
    if (typeof item !== 'string') fail(`${where}[${i}]`, `must be a string, got ${typeof item}`);
  });
  return list;
}

function readTls(spec, where, baseDir) {
  const tls = asObject(spec, where);
  known(tls, where, ['ca_file', 'cert_file', 'key_file', 'reject_unauthorized', 'servername']);

  const resolve = (file, key) => {
    if (!file) return undefined;
    const full = path.resolve(baseDir, file);
    if (!fs.existsSync(full)) fail(`${where}.${key}`, `file not found: ${full}`);
    return fs.readFileSync(full);
  };

  const options = {};
  const ca = resolve(asString(tls.ca_file, `${where}.ca_file`), 'ca_file');
  const cert = resolve(asString(tls.cert_file, `${where}.cert_file`), 'cert_file');
  const key = resolve(asString(tls.key_file, `${where}.key_file`), 'key_file');
  if (ca) options.ca = ca;
  if (cert) options.cert = cert;
  if (key) options.key = key;
  if (tls.servername) options.servername = asString(tls.servername, `${where}.servername`);
  options.rejectUnauthorized = asBool(tls.reject_unauthorized, `${where}.reject_unauthorized`, true);
  return options;
}

function readBroker(spec, where, { baseDir, defaultClientId }) {
  const broker = asObject(spec, where, { required: true });
  known(broker, where, [
    'url', 'username', 'password', 'client_id', 'clean', 'keepalive',
    'reconnect_period', 'connect_timeout', 'protocol_version', 'tls',
  ]);

  const url = asString(broker.url, `${where}.url`, { required: true });
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    fail(`${where}.url`, `is not a valid URL: ${url}`);
  }
  const schemes = ['mqtt:', 'mqtts:', 'tcp:', 'ssl:', 'ws:', 'wss:'];
  if (!schemes.includes(parsed.protocol)) {
    fail(`${where}.url`, `unsupported scheme "${parsed.protocol}" (have: ${schemes.join(' ')})`);
  }

  const protocolVersion = asInt(broker.protocol_version, `${where}.protocol_version`, 4, { min: 3, max: 5 });

  return {
    url,
    options: {
      clientId: asString(broker.client_id, `${where}.client_id`, { fallback: defaultClientId }),
      username: asString(broker.username, `${where}.username`) ?? undefined,
      password: asString(broker.password, `${where}.password`) ?? undefined,
      clean: asBool(broker.clean, `${where}.clean`, true),
      keepalive: asInt(broker.keepalive, `${where}.keepalive`, 60, { max: 65535 }),
      reconnectPeriod: asInt(broker.reconnect_period, `${where}.reconnect_period`, 5000, { max: 3600000 }),
      connectTimeout: asInt(broker.connect_timeout, `${where}.connect_timeout`, 30000, { min: 100, max: 3600000 }),
      protocolVersion,
      ...readTls(broker.tls, `${where}.tls`, baseDir),
    },
  };
}

function readKeys(spec, where) {
  const keys = asObject(spec, where);
  for (const [name, value] of Object.entries(keys)) {
    if (typeof value !== 'string') fail(`${where}.${name}`, `must be a string, got ${typeof value}`);
  }
  return keys;
}

function readSource(spec, baseDir) {
  const where = 'source';
  const source = asObject(spec, where, { required: true });
  known(source, where, ['broker', 'topics', 'qos', 'keys', 'try_all_keys']);

  const topics = asStringList(source.topics, `${where}.topics`, { required: true });
  if (topics.length === 0) fail(`${where}.topics`, 'needs at least one topic filter');

  let keyring;
  try {
    keyring = new Keyring({
      keys: readKeys(source.keys, `${where}.keys`),
      tryAll: asBool(source.try_all_keys, `${where}.try_all_keys`, false),
    });
  } catch (error) {
    fail(`${where}.keys`, error.message);
  }

  return {
    broker: readBroker(source.broker, `${where}.broker`, { baseDir, defaultClientId: null }),
    topics,
    qos: asInt(source.qos, `${where}.qos`, 0, { max: 2 }),
    keyring,
  };
}

function readDestination(spec, baseDir) {
  const where = 'destination';
  const destination = asObject(spec, where, { required: true });
  known(destination, where, [
    'broker', 'topic', 'qos', 'retain', 'encrypt', 'rehash_channel', 'keys',
  ]);

  const topic = asString(destination.topic, `${where}.topic`, { fallback: DEFAULT_TOPIC_TEMPLATE });
  assertValidTemplate(topic, `${where}.topic`);

  const encrypt = asBool(destination.encrypt, `${where}.encrypt`, true);
  let keyring;
  try {
    keyring = new Keyring({ keys: readKeys(destination.keys, `${where}.keys`) });
  } catch (error) {
    fail(`${where}.keys`, error.message);
  }
  if (encrypt && keyring.size === 0) {
    fail(`${where}.keys`, 'destination.encrypt is on but no keys are configured; add a "*" key or set encrypt: false');
  }

  return {
    broker: readBroker(destination.broker, `${where}.broker`, { baseDir, defaultClientId: null }),
    topic,
    qos: asInt(destination.qos, `${where}.qos`, 0, { max: 2 }),
    retain: asBool(destination.retain, `${where}.retain`, false),
    encrypt,
    rehashChannel: asBool(destination.rehash_channel, `${where}.rehash_channel`, true),
    keyring,
  };
}

/** Parses, validates and compiles a config file into ready-to-use objects. */
export function loadConfig(file, { env = process.env } = {}) {
  const full = path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(full, 'utf8');
  } catch (error) {
    throw new ConfigError(
      error.code === 'ENOENT'
        ? `config file not found: ${full}`
        : `cannot read config file ${full}: ${error.message}`,
    );
  }

  let raw;
  try {
    raw = YAML.parse(text, { prettyErrors: true });
  } catch (error) {
    throw new ConfigError(`${full}: ${error.message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(`${full}: expected a YAML mapping at the top level`);
  }

  const expanded = expandEnv(raw, env, path.basename(full));
  known(expanded, 'config', ['log', 'source', 'destination', 'rules']);

  const logSpec = asObject(expanded.log, 'log');
  known(logSpec, 'log', ['level', 'format']);

  const baseDir = path.dirname(full);
  const config = {
    file: full,
    log: {
      level: asString(logSpec.level, 'log.level', { fallback: 'info' }),
      format: asString(logSpec.format, 'log.format', { fallback: 'text' }),
    },
    source: readSource(expanded.source, baseDir),
    destination: readDestination(expanded.destination, baseDir),
  };

  if (expanded.rules !== undefined && expanded.rules !== null && !Array.isArray(expanded.rules)) {
    fail('rules', 'must be a list of rules');
  }
  try {
    config.pipeline = new Pipeline(expanded.rules ?? []);
  } catch (error) {
    throw new ConfigError(error.message);
  }

  return config;
}

export { ConfigError };
