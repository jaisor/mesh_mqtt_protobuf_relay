#!/usr/bin/env node
import { loadConfig } from './config.js';
import { startRelay } from './relay.js';

function printUsage() {
  console.log('Usage: mesh-mqtt-protobuf-relay [config.yaml]');
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  printUsage();
  process.exit(0);
}

try {
  const configPath = process.argv[2] ?? 'config.yaml';
  const config = loadConfig(configPath);
  const relay = startRelay(config, { logger: console });

  console.log(`Relay started with ${config.configPath}`);

  const shutdown = async (signal) => {
    console.log(`Received ${signal}, stopping relay`);
    await relay.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
