import { getPath, hasPath } from './paths.js';

/**
 * Compiles a `match:` block into a predicate over the packet view.
 *
 * Every path in the block must hold for the rule to fire. A bare value means
 * equality; an object selects an operator:
 *
 *   match:
 *     data.portnum: POSITION_APP
 *     packet.from: { in: [287454020, 305419896] }
 *     envelope.channel_id: { regex: "^Long" }
 *     packet.rx_snr: { lt: -12 }
 *     payload.latitude_i: { exists: true }
 *     any:
 *       - { topic.channel: LongFast }
 *       - { topic.channel: MediumFast }
 */

const GROUPS = new Set(['all', 'any', 'none', 'not']);

/** Loose equality so YAML `3` matches the string "3" and enum names match. */
function equals(actual, expected) {
  if (actual === expected) return true;
  if (actual === null || actual === undefined || expected === null || expected === undefined) return false;
  if (typeof actual === 'number' || typeof expected === 'number') {
    return Number(actual) === Number(expected);
  }
  if (typeof actual === 'boolean' || typeof expected === 'boolean') {
    return Boolean(actual) === Boolean(expected);
  }
  return String(actual) === String(expected);
}

function asNumber(value) {
  const n = Number(value);
  if (Number.isNaN(n)) throw new Error(`expected a number, got ${JSON.stringify(value)}`);
  return n;
}

const OPERATORS = {
  eq: (spec) => (actual) => equals(actual, spec),
  ne: (spec) => (actual) => !equals(actual, spec),
  in: (spec) => {
    const list = [].concat(spec);
    return (actual) => list.some((item) => equals(actual, item));
  },
  nin: (spec) => {
    const list = [].concat(spec);
    return (actual) => !list.some((item) => equals(actual, item));
  },
  regex: (spec) => {
    const re = typeof spec === 'string'
      ? new RegExp(spec)
      : new RegExp(spec.pattern, spec.flags ?? '');
    return (actual) => actual !== undefined && actual !== null && re.test(String(actual));
  },
  gt: (spec) => (actual) => actual !== undefined && actual !== null && asNumber(actual) > asNumber(spec),
  gte: (spec) => (actual) => actual !== undefined && actual !== null && asNumber(actual) >= asNumber(spec),
  lt: (spec) => (actual) => actual !== undefined && actual !== null && asNumber(actual) < asNumber(spec),
  lte: (spec) => (actual) => actual !== undefined && actual !== null && asNumber(actual) <= asNumber(spec),
  contains: (spec) => (actual) => {
    if (Array.isArray(actual)) return actual.some((item) => equals(item, spec));
    return actual !== undefined && actual !== null && String(actual).includes(String(spec));
  },
  starts_with: (spec) => (actual) => String(actual ?? '').startsWith(String(spec)),
  ends_with: (spec) => (actual) => String(actual ?? '').endsWith(String(spec)),
  empty: (spec) => (actual) => {
    const isEmpty = actual === undefined || actual === null || actual === ''
      || (Array.isArray(actual) && actual.length === 0);
    return isEmpty === Boolean(spec);
  },
};

/** `exists` is the one operator that asks about the path, not the value. */
function compileCondition(path, spec, where) {
  if (spec !== null && typeof spec === 'object' && !Array.isArray(spec)) {
    const checks = [];
    for (const [name, operand] of Object.entries(spec)) {
      if (name === 'exists') {
        const want = Boolean(operand);
        checks.push((view) => hasPath(view, path) === want);
        continue;
      }
      const factory = OPERATORS[name] ?? OPERATORS[name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];
      if (!factory) {
        throw new Error(`${where}: unknown operator "${name}" for ${path} (have: exists, ${Object.keys(OPERATORS).join(', ')})`);
      }
      const test = factory(operand);
      checks.push((view) => test(getPath(view, path)));
    }
    if (checks.length === 0) throw new Error(`${where}: empty condition for ${path}`);
    return (view) => checks.every((check) => check(view));
  }

  const test = OPERATORS.eq(spec);
  return (view) => test(getPath(view, path));
}

export function compileMatch(spec, where = 'match') {
  if (spec === null || spec === undefined) return () => true;
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`${where}: must be a mapping of paths to expected values`);
  }

  const checks = [];
  for (const [key, value] of Object.entries(spec)) {
    if (!GROUPS.has(key)) {
      checks.push(compileCondition(key, value, where));
      continue;
    }
    const at = `${where}.${key}`;
    if (key === 'not') {
      const inner = compileMatch(value, at);
      checks.push((view) => !inner(view));
    } else {
      if (!Array.isArray(value)) throw new Error(`${at}: must be a list of match blocks`);
      const inners = value.map((item, i) => compileMatch(item, `${at}[${i}]`));
      if (key === 'all') checks.push((view) => inners.every((fn) => fn(view)));
      if (key === 'any') checks.push((view) => inners.some((fn) => fn(view)));
      if (key === 'none') checks.push((view) => !inners.some((fn) => fn(view)));
    }
  }

  if (checks.length === 0) return () => true;
  return (view) => checks.every((check) => check(view));
}
