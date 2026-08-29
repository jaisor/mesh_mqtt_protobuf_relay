# mesh_mqtt_protobuf_relay

Listens for Meshtastic protobuf packets on an MQTT server/topic, rewrites them and posts them to another server/topic.

## Configuration

The relay reads `config.yaml` by default, or a path passed as the first CLI argument.

```yaml
source:
  url: mqtt://source-broker:1883
  topics:
    - msh/source/#

destination:
  url: mqtt://destination-broker:1883
  topics:
    - msh/destination

messageType: serviceEnvelope

rewrites:
  channelId: rewritten-channel
  gatewayId: relay-gateway
  packet.hopLimit: 3
  packet.from: 123456789
```

Supported `messageType` values are `serviceEnvelope`, `meshPacket`, `fromRadio`, and `toRadio`. The `rewrites` section accepts dot-separated field paths that are applied to the decoded protobuf message before it is published to the destination topic(s).

## Run locally

```bash
npm install
npm start
```

To use a different config file:

```bash
node src/cli.js /path/to/config.yaml
```

## Run in Docker

```bash
docker build -t mesh-mqtt-protobuf-relay .
docker run --rm \
  -v "$(pwd)/config.yaml:/app/config.yaml:ro" \
  mesh-mqtt-protobuf-relay
```
