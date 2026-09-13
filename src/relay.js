import { Broker } from './mqtt/client.js';
import { decodePacket, encodePacket } from './meshtastic/packet.js';
import { assertPublishable } from './meshtastic/topic.js';
import { render } from './rules/template.js';

const STATS_INTERVAL_MS = 300000;

/**
 * Source broker -> decode -> rewrite rules -> encode -> destination broker.
 *
 * A packet the relay cannot decrypt still flows through: its envelope fields
 * (channel name, gateway) are rewritable, and the encrypted payload is passed
 * along untouched.
 */
export class Relay {
  #config;
  #log;
  #source;
  #destination;
  #dryRun;
  #statsTimer = null;

  stats = {
    received: 0,
    unparseable: 0,
    undecryptable: 0,
    dropped: 0,
    published: 0,
    failed: 0,
  };

  constructor(config, { log, dryRun = false } = {}) {
    this.#config = config;
    this.#log = log;
    this.#dryRun = dryRun;

    this.#source = new Broker({
      role: 'source',
      url: config.source.broker.url,
      options: config.source.broker.options,
      log,
    });
    this.#destination = dryRun ? null : new Broker({
      role: 'destination',
      url: config.destination.broker.url,
      options: config.destination.broker.options,
      log,
    });
  }

  async start() {
    if (this.#destination) await this.#destination.connect();
    await this.#source.connect();

    this.#source.onMessage((topic, message) => {
      this.#handle(topic, message).catch((error) => {
        this.stats.failed += 1;
        this.#log.error('unhandled error while relaying', { topic, error: error.message });
      });
    });

    await this.#source.subscribe(this.#config.source.topics, this.#config.source.qos);

    this.#statsTimer = setInterval(() => this.logStats(), STATS_INTERVAL_MS);
    this.#statsTimer.unref?.();

    this.#log.info(this.#dryRun ? 'relay running (dry run, nothing is published)' : 'relay running', {
      rules: this.#config.pipeline.size,
    });
  }

  async #handle(topic, message) {
    this.stats.received += 1;
    const log = this.#log;

    const decoded = decodePacket({
      topic,
      message,
      keyring: this.#config.source.keyring,
    });
    if (!decoded.ok) {
      this.stats.unparseable += 1;
      log.debug('skipping message', { topic, reason: decoded.reason });
      return;
    }

    const { view } = decoded;
    if (view.meta.encrypted && !view.meta.decrypted) {
      this.stats.undecryptable += 1;
      log.debug('relaying opaque payload', {
        topic,
        channel: view.envelope.channelId,
        reason: view.meta.reason,
      });
    }

    const result = this.#config.pipeline.run(view);
    if (result.dropped) {
      this.stats.dropped += 1;
      log.debug('dropped by rules', { topic, rules: result.matched });
      return;
    }

    let outTopic;
    try {
      outTopic = assertPublishable(result.topic ?? render(this.#config.destination.topic, view));
    } catch (error) {
      this.stats.failed += 1;
      log.warn('cannot build destination topic', { topic, error: error.message });
      return;
    }

    let payload;
    try {
      payload = encodePacket(view, {
        encrypt: this.#config.destination.encrypt,
        keyring: this.#config.destination.keyring,
        rehashChannel: this.#config.destination.rehashChannel,
        writes: result.writes,
      });
    } catch (error) {
      this.stats.failed += 1;
      log.warn('cannot re-encode packet', { topic, error: error.message });
      return;
    }

    if (log.enabled('debug')) {
      log.debug('relaying', {
        from: topic,
        to: outTopic,
        port: view.data?.portnum ?? 'encrypted',
        bytes: payload.length,
        rules: result.matched.length ? result.matched : undefined,
      });
    }
    if (log.enabled('trace')) log.trace('packet', { view: JSON.stringify(view) });

    if (this.#dryRun) {
      this.stats.published += 1;
      process.stdout.write(`${outTopic} ${payload.toString('base64')}\n`);
      return;
    }

    try {
      await this.#destination.publish(outTopic, payload, {
        qos: this.#config.destination.qos,
        retain: this.#config.destination.retain,
      });
      this.stats.published += 1;
    } catch (error) {
      this.stats.failed += 1;
      log.warn('publish failed', { topic: outTopic, error: error.message });
    }
  }

  logStats() {
    this.#log.info('stats', this.stats);
  }

  async stop() {
    if (this.#statsTimer) clearInterval(this.#statsTimer);
    await this.#source.end();
    if (this.#destination) await this.#destination.end();
    this.logStats();
  }
}
