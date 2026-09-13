/**
 * Dotted-path access into the packet view.
 *
 * Config is written against the names people read in the .proto files
 * (`payload.latitude_i`) while protobuf-es hands us camelCase (`latitudeI`), so
 * every lookup tries both spellings. Array elements can be addressed either way:
 * `payload.neighbors[0].node_id` or `payload.neighbors.0.node_id`.
 */

const cache = new Map();

export function parsePath(path) {
  if (Array.isArray(path)) return path;
  let parsed = cache.get(path);
  if (parsed) return parsed;

  parsed = String(path)
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((segment) => segment !== '');
  if (parsed.length === 0) throw new Error(`empty path: ${JSON.stringify(path)}`);
  cache.set(path, parsed);
  return parsed;
}

function toCamel(key) {
  return key.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}

/**
 * One canonical spelling of a path, so `payload.precision_bits` written in
 * config can be matched against `payload.precisionBits` as it ends up on the
 * view. Used to trace a field back to the rule that set it.
 */
export function normalizePath(path) {
  return parsePath(path).map(toCamel).join('.');
}

function toSnake(key) {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** The spelling of `key` that actually exists on `obj`, or null. */
function resolveKey(obj, key) {
  if (obj === null || typeof obj !== 'object') return null;
  if (Object.hasOwn(obj, key)) return key;
  for (const alt of [toCamel(key), toSnake(key)]) {
    if (alt !== key && Object.hasOwn(obj, alt)) return alt;
  }
  return null;
}

/** The spelling to write under: an existing one if present, else camelCase. */
function writeKey(obj, key) {
  return resolveKey(obj, key) ?? toCamel(key);
}

export function getPath(root, path) {
  const segments = parsePath(path);
  let node = root;
  for (const segment of segments) {
    if (node === null || node === undefined) return undefined;
    if (Array.isArray(node)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      node = node[index];
      continue;
    }
    const key = resolveKey(node, segment);
    if (key === null) return undefined;
    node = node[key];
  }
  return node;
}

export function hasPath(root, path) {
  const segments = parsePath(path);
  let node = root;
  for (let i = 0; i < segments.length; i++) {
    if (node === null || node === undefined || typeof node !== 'object') return false;
    if (Array.isArray(node)) {
      const index = Number(segments[i]);
      if (!Number.isInteger(index) || index >= node.length) return false;
      node = node[index];
      continue;
    }
    const key = resolveKey(node, segments[i]);
    if (key === null) return false;
    node = node[key];
  }
  return true;
}

export function setPath(root, path, value) {
  const segments = parsePath(path);
  let node = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];
    if (Array.isArray(node)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) throw new Error(`cannot index array with "${segment}" in ${path}`);
      if (node[index] === null || typeof node[index] !== 'object') {
        node[index] = /^\d+$/.test(segments[i + 1]) ? [] : {};
      }
      node = node[index];
      continue;
    }
    if (node === null || typeof node !== 'object') {
      throw new Error(`cannot descend into "${segment}" in ${path}`);
    }
    const key = writeKey(node, segment);
    if (node[key] === null || typeof node[key] !== 'object') {
      node[key] = /^\d+$/.test(segments[i + 1]) ? [] : {};
    }
    node = node[key];
  }

  const last = segments[segments.length - 1];
  if (Array.isArray(node)) {
    const index = Number(last);
    if (!Number.isInteger(index)) throw new Error(`cannot index array with "${last}" in ${path}`);
    node[index] = value;
  } else {
    node[writeKey(node, last)] = value;
  }
  return root;
}

/** Deletes the value at `path`. Array elements are spliced out, not left as holes. */
export function removePath(root, path) {
  const segments = parsePath(path);
  const parent = segments.length === 1 ? root : getPath(root, segments.slice(0, -1));
  if (parent === null || parent === undefined || typeof parent !== 'object') return false;

  const last = segments[segments.length - 1];
  if (Array.isArray(parent)) {
    const index = Number(last);
    if (!Number.isInteger(index) || index >= parent.length) return false;
    parent.splice(index, 1);
    return true;
  }
  const key = resolveKey(parent, last);
  if (key === null) return false;
  delete parent[key];
  return true;
}
