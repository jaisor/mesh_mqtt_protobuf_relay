/**
 * `${VAR}` expansion for config values, so secrets stay out of config.yaml:
 *
 *   password: ${MQTT_PASSWORD}          required, fails if unset
 *   url: ${BROKER_URL:-mqtt://localhost:1883}   with a default
 *   password: ${MQTT_PASSWORD:?set this in the container env}   custom message
 *
 * Write `$${literal}` when you want a literal dollar-brace.
 */
const PATTERN = /\$(\$)?\{([A-Za-z_][A-Za-z0-9_]*)(?::([-?])([^}]*))?\}/g;

export function expandEnv(value, env = process.env, where = 'config') {
  if (typeof value === 'string') {
    return value.replace(PATTERN, (match, escaped, name, operator, operand) => {
      if (escaped) return match.slice(1);
      const found = env[name];
      if (found !== undefined && found !== '') return found;
      if (operator === '-') return operand;
      if (operator === '?') throw new Error(`${where}: ${operand || `\${${name}} is not set`}`);
      throw new Error(`${where}: environment variable ${name} is not set`);
    });
  }

  if (Array.isArray(value)) {
    return value.map((item, i) => expandEnv(item, env, `${where}[${i}]`));
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, expandEnv(inner, env, `${where}.${key}`)]),
    );
  }

  return value;
}
