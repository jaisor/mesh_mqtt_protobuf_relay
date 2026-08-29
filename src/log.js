const LEVELS = { error: 0, warn: 1, info: 2, debug: 3, trace: 4 };

const COLORS = {
  error: '\x1b[31m', warn: '\x1b[33m', info: '\x1b[36m',
  debug: '\x1b[35m', trace: '\x1b[90m',
};
const RESET = '\x1b[0m';

const useColor = process.stderr.isTTY && !process.env.NO_COLOR;

function formatText(level, scope, message, fields) {
  const stamp = new Date().toISOString();
  const tag = level.toUpperCase().padEnd(5);
  const head = useColor ? `${COLORS[level]}${tag}${RESET}` : tag;
  const where = scope ? ` [${scope}]` : '';
  const extra = Object.entries(fields ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` ${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join('');
  return `${stamp} ${head}${where} ${message}${extra}`;
}

function formatJson(level, scope, message, fields) {
  return JSON.stringify({ time: new Date().toISOString(), level, scope, message, ...fields });
}

export function createLogger({ level = 'info', format = 'text' } = {}) {
  if (!(level in LEVELS)) {
    throw new Error(`log.level: unknown level "${level}" (have: ${Object.keys(LEVELS).join(', ')})`);
  }
  if (format !== 'text' && format !== 'json') {
    throw new Error(`log.format: must be "text" or "json", got "${format}"`);
  }

  const threshold = LEVELS[level];
  const render = format === 'json' ? formatJson : formatText;

  const make = (scope) => {
    const logger = { level, scope: scope ?? null };
    for (const [name, rank] of Object.entries(LEVELS)) {
      logger[name] = (message, fields) => {
        if (rank > threshold) return;
        process.stderr.write(`${render(name, scope, message, fields)}\n`);
      };
    }
    logger.enabled = (name) => LEVELS[name] <= threshold;
    logger.child = (childScope) => make(scope ? `${scope}:${childScope}` : childScope);
    return logger;
  };

  return make(null);
}
