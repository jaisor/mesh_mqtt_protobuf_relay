import { parseKey } from './crypto.js';

/**
 * The set of channel PSKs available on one side of the relay.
 *
 * Keys are looked up by Meshtastic channel name. `*` is the fallback used when
 * the channel has no entry of its own; with `tryAll` the relay will also brute
 * force every other configured key, which is how you pick up traffic on a
 * channel whose name you do not know in advance.
 */
export class Keyring {
  #keys = new Map();
  #fallback = null;
  #tryAll = false;

  constructor({ keys = {}, tryAll = false } = {}) {
    this.#tryAll = Boolean(tryAll);
    for (const [name, value] of Object.entries(keys ?? {})) {
      let key;
      try {
        key = parseKey(value);
      } catch (error) {
        throw new Error(`key "${name}": ${error.message}`);
      }
      if (!key) continue;
      if (name === '*' || name === 'default') this.#fallback = { name, key };
      else this.#keys.set(name, key);
    }
  }

  get size() {
    return this.#keys.size + (this.#fallback ? 1 : 0);
  }

  get names() {
    const names = [...this.#keys.keys()];
    if (this.#fallback) names.push(this.#fallback.name);
    return names;
  }

  /** The single key to encrypt with for a channel: exact match, else fallback. */
  keyFor(channelId) {
    return this.#keys.get(channelId) ?? this.#fallback?.key ?? null;
  }

  /** Keys to attempt when decrypting, best guess first. */
  candidatesFor(channelId) {
    const seen = new Set();
    const out = [];
    const push = (name, key) => {
      if (!key || seen.has(name)) return;
      seen.add(name);
      out.push({ name, key });
    };

    const exact = this.#keys.get(channelId);
    if (exact) push(channelId, exact);
    if (this.#fallback) push(this.#fallback.name, this.#fallback.key);
    if (this.#tryAll) {
      for (const [name, key] of this.#keys) push(name, key);
    }
    return out;
  }
}
