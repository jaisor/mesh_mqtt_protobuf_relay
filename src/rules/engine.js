import { compileMatch } from './match.js';
import { getPath, hasPath, normalizePath, removePath, setPath } from './paths.js';
import { assertValidTemplate, renderDeep } from './template.js';

/**
 * The rewrite pipeline: an ordered list of rules, each a `match` block and a
 * list of actions. Rules are tried top to bottom and every matching rule runs,
 * so later rules see the edits made by earlier ones.
 *
 *   rules:
 *     - name: rename the channel
 *       match: { envelope.channel_id: LongFast }
 *       actions:
 *         - set: { envelope.channel_id: Relayed }
 *
 *     - name: coarsen position, strip altitude
 *       match: { data.portnum: POSITION_APP }
 *       actions:
 *         - round: { payload.latitude_i: 100000, payload.longitude_i: 100000 }
 *         - remove: [ payload.altitude, payload.ground_speed ]
 *         - set: { payload.precision_bits: 13 }
 *
 *     - name: never relay admin traffic
 *       match: { data.portnum: ADMIN_APP }
 *       actions: [ { drop: true } ]
 */

const ACTIONS = {
  /** Assign values, overwriting whatever is there. Values may be templates. */
  set(spec, where) {
    assertMapping(spec, where);
    for (const value of Object.values(spec)) assertTemplates(value, where);
    return (view, ctx) => {
      for (const [path, value] of Object.entries(spec)) {
        setPath(view, path, renderDeep(value, view));
        ctx.wrote(path);
      }
    };
  },

  /** Assign only where the field is absent, for filling gaps without clobbering. */
  default(spec, where) {
    assertMapping(spec, where);
    for (const value of Object.values(spec)) assertTemplates(value, where);
    return (view, ctx) => {
      for (const [path, value] of Object.entries(spec)) {
        if (hasPath(view, path)) continue;
        setPath(view, path, renderDeep(value, view));
        ctx.wrote(path);
      }
    };
  },

  /** Delete fields entirely, so they are absent on the wire rather than zeroed. */
  remove(spec, where) {
    const paths = [].concat(spec);
    if (paths.some((path) => typeof path !== 'string')) {
      throw new Error(`${where}: remove takes a path or a list of paths`);
    }
    return (view) => {
      for (const path of paths) removePath(view, path);
    };
  },

  /** Quantise numbers to a step - the usual way to blur a position. */
  round(spec, where) {
    assertMapping(spec, where);
    const steps = Object.entries(spec).map(([path, step]) => {
      const size = Number(step);
      if (!Number.isFinite(size) || size <= 0) {
        throw new Error(`${where}: round step for ${path} must be a positive number, got ${step}`);
      }
      return [path, size];
    });
    return (view) => {
      for (const [path, step] of steps) {
        const value = getPath(view, path);
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        setPath(view, path, Math.round(value / step) * step);
      }
    };
  },

  /** Override the destination topic for this packet. */
  topic(spec, where) {
    if (typeof spec !== 'string') throw new Error(`${where}: topic takes a template string`);
    assertValidTemplate(spec, where);
    return (view, ctx) => {
      ctx.topic = renderDeep(spec, view);
    };
  },

  /** Discard the packet and stop. */
  drop(spec) {
    if (spec === false) return () => {};
    return (view, ctx) => {
      ctx.dropped = true;
      return 'halt';
    };
  },

  /** Keep the packet but run no further rules. */
  stop(spec) {
    if (spec === false) return () => {};
    return () => 'halt';
  },
};

function assertMapping(spec, where) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`${where}: expected a mapping of paths to values`);
  }
}

function assertTemplates(value, where) {
  if (Array.isArray(value)) return value.forEach((item) => assertTemplates(item, where));
  if (value !== null && typeof value === 'object') {
    return Object.values(value).forEach((item) => assertTemplates(item, where));
  }
  assertValidTemplate(value, where);
}

function compileAction(spec, where) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`${where}: each action must be a mapping like "{ set: {...} }"`);
  }
  const names = Object.keys(spec);
  if (names.length !== 1) {
    throw new Error(`${where}: each list item must hold exactly one action, got [${names.join(', ')}]`);
  }
  const [name] = names;
  const factory = ACTIONS[name];
  if (!factory) {
    throw new Error(`${where}: unknown action "${name}" (have: ${Object.keys(ACTIONS).join(', ')})`);
  }
  return factory(spec[name], `${where}.${name}`);
}

function compileRule(spec, index) {
  const where = `rules[${index}]${spec?.name ? ` (${spec.name})` : ''}`;
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`${where}: must be a mapping`);
  }

  const known = new Set(['name', 'match', 'when', 'actions', 'enabled']);
  const unknown = Object.keys(spec).filter((key) => !known.has(key));
  if (unknown.length) {
    throw new Error(`${where}: unknown key(s) ${unknown.join(', ')} (have: ${[...known].join(', ')})`);
  }
  if (spec.match && spec.when) throw new Error(`${where}: use either "match" or "when", not both`);

  const actions = spec.actions ?? [];
  if (!Array.isArray(actions)) throw new Error(`${where}.actions: must be a list`);
  if (actions.length === 0) throw new Error(`${where}: has no actions`);

  return {
    name: spec.name ?? `rule ${index + 1}`,
    enabled: spec.enabled !== false,
    test: compileMatch(spec.match ?? spec.when, `${where}.match`),
    run: actions.map((action, i) => compileAction(action, `${where}.actions[${i}]`)),
  };
}

export class Pipeline {
  #rules;

  constructor(rules = []) {
    if (!Array.isArray(rules)) throw new Error('rules: must be a list');
    this.#rules = rules.map(compileRule).filter((rule) => rule.enabled);
  }

  get size() {
    return this.#rules.length;
  }

  get names() {
    return this.#rules.map((rule) => rule.name);
  }

  /**
   * Runs the rules against a view, mutating it in place.
   *
   * Returns which rules fired, whether the packet was dropped, any topic a rule
   * chose for it, and `writes`: every field a rule assigned, keyed by its
   * canonical path. A `set` aimed at the wrong portnum only shows up later when
   * the payload is re-encoded, and `writes` is what lets that error name the
   * rule responsible.
   */
  run(view) {
    const writes = new Map();
    const ctx = {
      dropped: false,
      topic: null,
      rule: null,
      wrote(path) {
        writes.set(normalizePath(path), { rule: ctx.rule, path });
      },
    };
    const matched = [];

    for (const rule of this.#rules) {
      if (!rule.test(view)) continue;
      matched.push(rule.name);
      ctx.rule = rule.name;
      let halted = false;
      for (const action of rule.run) {
        if (action(view, ctx) === 'halt') {
          halted = true;
          break;
        }
      }
      if (halted) break;
    }

    return { view, matched, dropped: ctx.dropped, topic: ctx.topic, writes };
  }
}
