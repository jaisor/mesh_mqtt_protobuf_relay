/**
 * Meshtastic MQTT topics look like `<root>/<version>/<type>/<channel>/<gateway>`,
 * e.g. `msh/US/CA/2/e/LongFast/!a1b2c3d4`. The root can have any number of region
 * segments, so the parse walks in from the right.
 */
export function parseTopic(topic) {
  const parts = String(topic).split('/');
  const parsed = { raw: topic, root: null, version: null, type: null, channel: null, gateway: null };
  if (parts.length < 5) return parsed;

  const [gateway, channel, type, version] = parts.slice(-4).reverse();
  // A trailing `2/e/<chan>/<gw>` shape is what marks this as a Meshtastic topic.
  if (!/^\d+$/.test(version)) return parsed;

  parsed.root = parts.slice(0, -4).join('/');
  parsed.version = version;
  parsed.type = type;
  parsed.channel = channel;
  parsed.gateway = gateway;
  return parsed;
}

/** True when a `+`/`#` wildcard subscription would match this concrete topic. */
export function topicMatches(filter, topic) {
  const f = String(filter).split('/');
  const t = String(topic).split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

/** MQTT forbids wildcards in a topic you publish to, and rejects empty levels. */
export function assertPublishable(topic) {
  if (!topic || typeof topic !== 'string') throw new Error('publish topic is empty');
  if (topic.includes('+') || topic.includes('#')) {
    throw new Error(`publish topic must not contain wildcards: ${topic}`);
  }
  if (topic.split('/').some((level) => level === '')) {
    throw new Error(`publish topic has an empty level: ${topic}`);
  }
  return topic;
}

/** Node numbers are shown as `!` plus 8 lowercase hex digits. */
export function nodeIdToHex(num) {
  return `!${(num >>> 0).toString(16).padStart(8, '0')}`;
}

/** Parses `!a1b2c3d4` (or a bare decimal) back into a node number. */
export function hexToNodeId(value) {
  if (typeof value === 'number') return value >>> 0;
  const text = String(value).trim();
  if (text.startsWith('!')) return parseInt(text.slice(1), 16) >>> 0;
  if (/^0x/i.test(text)) return parseInt(text.slice(2), 16) >>> 0;
  if (/^\d+$/.test(text)) return Number(text) >>> 0;
  throw new Error(`not a node id: ${value}`);
}
