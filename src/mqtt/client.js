import crypto from 'node:crypto';
import mqtt from 'mqtt';

/** Distinct client ids matter: a broker kicks off the older holder of an id. */
function defaultClientId(role) {
  return `mesh-relay-${role}-${crypto.randomBytes(4).toString('hex')}`;
}

function clean(options) {
  return Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined && value !== null),
  );
}

/**
 * A thin wrapper over mqtt.js that logs the connection lifecycle and lets the
 * relay await the first successful connect. Reconnection is left to mqtt.js.
 */
export class Broker {
  #client = null;
  #log;
  #role;
  #url;
  #options;
  #everConnected = false;

  constructor({ role, url, options, log }) {
    this.#role = role;
    this.#url = url;
    this.#options = clean({ ...options, clientId: options.clientId ?? defaultClientId(role) });
    this.#log = log.child(role);
  }

  get url() {
    return this.#url;
  }

  get connected() {
    return Boolean(this.#client?.connected);
  }

  get clientId() {
    return this.#options.clientId;
  }

  /**
   * Connects and resolves once the broker accepts us. Later drops are handled
   * by mqtt.js reconnection rather than by rejecting this promise.
   */
  connect() {
    this.#log.info('connecting', { url: this.#url, clientId: this.#options.clientId });
    this.#client = mqtt.connect(this.#url, this.#options);

    this.#client.on('connect', (packet) => {
      this.#everConnected = true;
      this.#log.info('connected', { sessionPresent: packet?.sessionPresent });
    });
    this.#client.on('reconnect', () => this.#log.warn('reconnecting'));
    this.#client.on('close', () => this.#log.debug('connection closed'));
    this.#client.on('offline', () => this.#log.warn('offline'));
    this.#client.on('error', (error) => this.#log.error('client error', { error: error.message }));

    return new Promise((resolve, reject) => {
      const onConnect = () => {
        this.#client.removeListener('error', onError);
        resolve(this);
      };
      const onError = (error) => {
        // Once we have been connected at least once, errors are transient and
        // mqtt.js will keep retrying; only the very first failure is fatal.
        if (this.#everConnected) return;
        this.#client.removeListener('connect', onConnect);
        this.#client.end(true, () => reject(error));
      };
      this.#client.once('connect', onConnect);
      this.#client.on('error', onError);
    });
  }

  async subscribe(topics, qos) {
    const granted = await this.#client.subscribeAsync(topics, { qos });
    for (const { topic, qos: given } of granted ?? []) {
      if (given > 2) this.#log.error('subscription refused by broker', { topic });
      else this.#log.info('subscribed', { topic, qos: given });
    }
    return granted;
  }

  onMessage(handler) {
    this.#client.on('message', handler);
  }

  publish(topic, payload, options) {
    return this.#client.publishAsync(topic, payload, options);
  }

  async end() {
    if (!this.#client) return;
    await this.#client.endAsync(false).catch(() => this.#client.end(true));
    this.#log.info('disconnected');
  }
}
