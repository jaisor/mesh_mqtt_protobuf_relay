#!/usr/bin/env node
import fs from 'node:fs';
import { Command, Option } from 'commander';

import { ConfigError, loadConfig } from './config/load.js';
import { createLogger } from './log.js';
import { decodePacket, encodePacket } from './meshtastic/packet.js';
import { buildEnvelope, topicFor } from './meshtastic/sample.js';
import { Relay } from './relay.js';
import { toPortNum } from './meshtastic/portnums.js';
import { assertPublishable } from './meshtastic/topic.js';
import { render } from './rules/template.js';

const DEFAULT_CONFIG = process.env.RELAY_CONFIG ?? './config.yaml';

const program = new Command()
  .name('mesh-relay')
  .description('Relay Meshtastic protobuf packets between MQTT brokers, rewriting them on the way through.')
  .version('1.0.0');

const configOption = () => new Option('-c, --config <file>', 'path to config.yaml')
  .default(DEFAULT_CONFIG)
  .env('RELAY_CONFIG');

const logOptions = (command) => command
  .addOption(new Option('--log-level <level>', 'override log.level')
    .choices(['error', 'warn', 'info', 'debug', 'trace']))
  .addOption(new Option('--log-format <format>', 'override log.format').choices(['text', 'json']));

/** Config first, logger second, so config errors are reported plainly. */
function open(options) {
  const config = loadConfig(options.config);
  const log = createLogger({
    level: options.logLevel ?? config.log.level,
    format: options.logFormat ?? config.log.format,
  });
  return { config, log };
}

function summarise(config) {
  return [
    `config       ${config.file}`,
    `source       ${config.source.broker.url}`,
    `  topics     ${config.source.topics.join(', ')}`,
    `  keys       ${config.source.keyring.size ? config.source.keyring.names.join(', ') : '(none)'}`,
    `destination  ${config.destination.broker.url}`,
    `  topic      ${config.destination.topic}`,
    `  encrypt    ${config.destination.encrypt}`,
    `  keys       ${config.destination.keyring.size ? config.destination.keyring.names.join(', ') : '(none)'}`,
    `rules        ${config.pipeline.size ? config.pipeline.names.join(', ') : '(none)'}`,
  ].join('\n');
}

logOptions(program.command('run', { isDefault: true }))
  .description('connect to both brokers and relay packets')
  .addOption(configOption())
  .option('--dry-run', 'decode and rewrite, but print to stdout instead of publishing')
  .action(async (options) => {
    const { config, log } = open(options);
    log.info('starting mesh-mqtt-protobuf-relay', { config: config.file });

    const relay = new Relay(config, { log, dryRun: Boolean(options.dryRun) });
    await relay.start();

    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.on(signal, () => {
        if (stopping) process.exit(130);
        stopping = true;
        log.info('shutting down', { signal });
        relay.stop().then(() => process.exit(0), () => process.exit(1));
      });
    }
  });

program.command('validate')
  .description('check config.yaml and print what it resolves to')
  .addOption(configOption())
  .action((options) => {
    const config = loadConfig(options.config);
    process.stdout.write(`${summarise(config)}\nconfig is valid\n`);
  });

logOptions(program.command('simulate'))
  .description('push one packet through the rules and show the before and after')
  .addOption(configOption())
  .option('-t, --topic <topic>', 'source topic to pretend the packet arrived on')
  .option('-p, --payload <data>', 'base64 ServiceEnvelope, or @file to read one')
  .option('--channel <name>', 'channel name for the generated sample packet', 'LongFast')
  .addOption(new Option('--port <portnum>', 'portnum for the generated sample packet')
    .choices(['POSITION_APP', 'NODEINFO_APP', 'TEXT_MESSAGE_APP', 'TELEMETRY_APP'])
    .default('POSITION_APP'))
  .action((options) => {
    const { config, log } = open(options);

    const message = options.payload
      ? readEnvelopeArgument(options.payload)
      : buildEnvelope({
        channelId: options.channel,
        portnum: toPortNum(options.port),
        payload: samplePayloadFor(options.port),
        key: config.source.keyring.keyFor(options.channel),
      });

    const topic = options.topic ?? topicFor(options.channel);
    const decoded = decodePacket({ topic, message, keyring: config.source.keyring });
    if (!decoded.ok) {
      log.error('cannot decode packet', { reason: decoded.reason });
      process.exitCode = 1;
      return;
    }

    const before = JSON.stringify(decoded.view, null, 2);
    const result = config.pipeline.run(decoded.view);

    process.stdout.write(`--- source topic\n${topic}\n`);
    process.stdout.write(`\n--- before rules\n${before}\n`);
    process.stdout.write(`\n--- rules matched\n${result.matched.join('\n') || '(none)'}\n`);

    if (result.dropped) {
      process.stdout.write('\n--- result\ndropped, nothing would be published\n');
      return;
    }

    process.stdout.write(`\n--- after rules\n${JSON.stringify(result.view, null, 2)}\n`);

    let outTopic;
    try {
      outTopic = assertPublishable(result.topic ?? render(config.destination.topic, result.view));
    } catch (error) {
      log.error('cannot build destination topic', { error: error.message });
      process.exitCode = 1;
      return;
    }

    let payload;
    try {
      payload = encodePacket(result.view, {
        encrypt: config.destination.encrypt,
        keyring: config.destination.keyring,
        rehashChannel: config.destination.rehashChannel,
        writes: result.writes,
      });
    } catch (error) {
      log.error('cannot re-encode packet', { error: error.message });
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`\n--- destination topic\n${outTopic}\n`);
    process.stdout.write(`\n--- destination payload (${payload.length} bytes, base64)\n${payload.toString('base64')}\n`);
  });

/** `--payload` is either base64 on the command line or `@file` holding either form. */
function readEnvelopeArgument(argument) {
  if (!argument.startsWith('@')) return Buffer.from(argument, 'base64');

  const raw = fs.readFileSync(argument.slice(1));
  const text = raw.toString('utf8').trim();
  if (/^[A-Za-z0-9+/=\s]+$/.test(text) && text.length > 0) {
    const decoded = Buffer.from(text, 'base64');
    if (decoded.length > 0) return decoded;
  }
  return raw;
}

function samplePayloadFor(port) {
  switch (port) {
    case 'TEXT_MESSAGE_APP':
      return { text: 'hello from the mesh' };
    case 'NODEINFO_APP':
      return { id: '!11223344', longName: 'Sample Node', shortName: 'SMPL', hwModel: 43 };
    case 'TELEMETRY_APP':
      return { time: 1700000000, variant: { case: 'deviceMetrics', value: { batteryLevel: 78, voltage: 3.9 } } };
    default:
      return { latitudeI: 377749000, longitudeI: -1224194000, altitude: 30, precisionBits: 32 };
  }
}

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof ConfigError) {
    process.stderr.write(`configuration error\n  ${error.message}\n`);
    process.exit(2);
  }
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
}
