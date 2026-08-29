import fs from 'node:fs';
import path from 'node:path';
import { load } from 'js-yaml';

const SUPPORTED_MESSAGE_TYPES = new Set(['serviceEnvelope', 'meshPacket', 'fromRadio', 'toRadio']);

function ensureObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be a mapping`);
  }
  return value;
}

function normalizeTopics(value, fieldName) {
  const normalized = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  if (normalized.length === 0 || normalized.some((topic) => typeof topic !== 'string' || topic.trim() === '')) {
    throw new Error(`${fieldName} must contain at least one non-empty topic`);
  }
  return normalized;
}

function normalizeEndpoint(value, name) {
  const endpoint = ensureObject(value, name);
  if (typeof endpoint.url !== 'string' || endpoint.url.trim() === '') {
    throw new Error(`${name}.url must be a non-empty string`);
  }

  return {
    url: endpoint.url,
    topics: normalizeTopics(endpoint.topics ?? endpoint.topic, `${name}.topics`),
    qos: endpoint.qos ?? 0,
    retain: endpoint.retain ?? false,
    options: {
      username: endpoint.username,
      password: endpoint.password,
      clientId: endpoint.clientId,
      keepalive: endpoint.keepalive,
      connectTimeout: endpoint.connectTimeout,
      rejectUnauthorized: endpoint.rejectUnauthorized,
      clean: endpoint.clean,
      protocolVersion: endpoint.protocolVersion,
    },
  };
}

function normalizeRewrites(value) {
  if (value == null) {
    return { set: {}, delete: [] };
  }

  const rewrites = ensureObject(value, 'rewrites');
  const setValues = rewrites.set ? ensureObject(rewrites.set, 'rewrites.set') : null;
  const deleteValues = rewrites.delete ?? [];

  return {
    set: setValues ?? Object.fromEntries(Object.entries(rewrites).filter(([key]) => key !== 'delete')),
    delete: Array.isArray(deleteValues) ? deleteValues : [deleteValues],
  };
}

export function loadConfig(configPath = 'config.yaml') {
  const resolvedPath = path.resolve(configPath);
  const fileContents = fs.readFileSync(resolvedPath, 'utf8');
  const rawConfig = load(fileContents);
  const config = ensureObject(rawConfig, 'config');
  const messageType = config.messageType ?? 'serviceEnvelope';

  if (!SUPPORTED_MESSAGE_TYPES.has(messageType)) {
    throw new Error(`messageType must be one of: ${Array.from(SUPPORTED_MESSAGE_TYPES).join(', ')}`);
  }

  return {
    configPath: resolvedPath,
    messageType,
    source: normalizeEndpoint(config.source, 'source'),
    destination: normalizeEndpoint(config.destination, 'destination'),
    rewrites: normalizeRewrites(config.rewrites),
  };
}
