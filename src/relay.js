import mqtt from 'mqtt';
import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { Mesh, Mqtt } from '@meshtastic/protobufs';

const MESSAGE_SCHEMAS = {
  serviceEnvelope: Mqtt.ServiceEnvelopeSchema,
  meshPacket: Mesh.MeshPacketSchema,
  fromRadio: Mesh.FromRadioSchema,
  toRadio: Mesh.ToRadioSchema,
};

function setPath(target, path, value) {
  const segments = path.split('.');
  let current = target;

  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    const nextValue = current[segment];
    if (nextValue == null || typeof nextValue !== 'object') {
      current[segment] = {};
    }
    current = current[segment];
  }

  current[segments.at(-1)] = value;
}

function deletePath(target, path) {
  const segments = path.split('.');
  let current = target;

  for (let index = 0; index < segments.length - 1; index += 1) {
    current = current?.[segments[index]];
    if (current == null || typeof current !== 'object') {
      return;
    }
  }

  if (current && typeof current === 'object') {
    delete current[segments.at(-1)];
  }
}

export function applyRewrites(message, rewrites = {}) {
  const nextMessage = message;

  for (const [fieldPath, value] of Object.entries(rewrites.set ?? {})) {
    setPath(nextMessage, fieldPath, value);
  }

  for (const fieldPath of rewrites.delete ?? []) {
    deletePath(nextMessage, fieldPath);
  }

  return nextMessage;
}

export function rewritePacketBuffer(payload, messageType, rewrites) {
  const schema = MESSAGE_SCHEMAS[messageType];
  if (!schema) {
    throw new Error(`Unsupported message type: ${messageType}`);
  }

  const decoded = fromBinary(schema, new Uint8Array(payload));
  applyRewrites(decoded, rewrites);
  return Buffer.from(toBinary(schema, decoded));
}

function publishAsync(client, topic, payload, options) {
  return new Promise((resolve, reject) => {
    client.publish(topic, payload, options, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function endAsync(client) {
  return new Promise((resolve) => {
    client.end(false, {}, resolve);
  });
}

function sanitizeOptions(options) {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
}

export function startRelay(config, { logger = console } = {}) {
  const sourceClient = mqtt.connect(config.source.url, sanitizeOptions(config.source.options));
  const destinationClient = mqtt.connect(config.destination.url, sanitizeOptions(config.destination.options));

  let shuttingDown = false;

  sourceClient.on('connect', () => {
    sourceClient.subscribe(config.source.topics, { qos: config.source.qos }, (error) => {
      if (error) {
        logger.error('Failed to subscribe to source topics', error);
        return;
      }
      logger.info(`Subscribed to ${config.source.topics.join(', ')}`);
    });
  });

  sourceClient.on('message', async (topic, payload) => {
    try {
      const rewrittenPayload = rewritePacketBuffer(payload, config.messageType, config.rewrites);
      await Promise.all(
        config.destination.topics.map((destinationTopic) =>
          publishAsync(destinationClient, destinationTopic, rewrittenPayload, {
            qos: config.destination.qos,
            retain: config.destination.retain,
          }),
        ),
      );
      logger.info(`Relayed ${topic} -> ${config.destination.topics.join(', ')}`);
    } catch (error) {
      logger.error(`Failed to relay message from ${topic}`, error);
    }
  });

  for (const client of [sourceClient, destinationClient]) {
    client.on('error', (error) => {
      logger.error('MQTT client error', error);
    });
  }

  return {
    async stop() {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      await Promise.all([endAsync(sourceClient), endAsync(destinationClient)]);
    },
  };
}
