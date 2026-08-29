import { getPath } from './paths.js';
import { nodeIdToHex } from '../meshtastic/topic.js';

/**
 * `{{ path }}` interpolation against the packet view, with optional filters:
 *
 *   "msh/US/2/e/{{ envelope.channel_id }}/{{ packet.from | hex }}"
 *
 * A string that is nothing but a single expression returns the underlying typed
 * value rather than its text, so `hop_limit: "{{ packet.hop_start }}"` stays a
 * number.
 */

const FILTERS = {
  hex: (value) => nodeIdToHex(Number(value)),
  lower: (value) => String(value).toLowerCase(),
  upper: (value) => String(value).toUpperCase(),
  trim: (value) => String(value).trim(),
  string: (value) => String(value),
  number: (value) => Number(value),
  // Strip the characters MQTT reserves so interpolated text is topic-safe.
  slug: (value) => String(value).replace(/[+#/\s]+/g, '_'),
};

const EXPRESSION = /\{\{\s*([^}]+?)\s*\}\}/g;

function evaluate(expression, view) {
  const [path, ...filters] = expression.split('|').map((part) => part.trim());
  let value = getPath(view, path);
  for (const name of filters) {
    const filter = FILTERS[name];
    if (!filter) throw new Error(`unknown template filter "${name}" in {{ ${expression} }}`);
    if (value === undefined || value === null) break;
    value = filter(value);
  }
  return value;
}

export function hasTemplate(value) {
  return typeof value === 'string' && value.includes('{{');
}

/** Renders `value` against `view`. Non-strings and non-templates pass through. */
export function render(value, view) {
  if (!hasTemplate(value)) return value;

  const whole = value.match(/^\{\{\s*([^}]+?)\s*\}\}$/);
  if (whole) return evaluate(whole[1], view);

  return value.replace(EXPRESSION, (_, expression) => {
    const result = evaluate(expression, view);
    return result === undefined || result === null ? '' : String(result);
  });
}

/** Renders every string inside a nested structure. */
export function renderDeep(value, view) {
  if (Array.isArray(value)) return value.map((item) => renderDeep(item, view));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, renderDeep(inner, view)]),
    );
  }
  return render(value, view);
}

/** Throws on unknown filters, so a bad template fails at config load. */
export function assertValidTemplate(value, where) {
  if (!hasTemplate(value)) return;
  for (const match of String(value).matchAll(EXPRESSION)) {
    const [, ...filters] = match[1].split('|').map((part) => part.trim());
    for (const name of filters) {
      if (!(name in FILTERS)) {
        throw new Error(`${where}: unknown template filter "${name}" (have: ${Object.keys(FILTERS).join(', ')})`);
      }
    }
  }
}
