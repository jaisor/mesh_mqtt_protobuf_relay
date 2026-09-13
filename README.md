# mesh_mqtt_protobuf_relay

Listens for Meshtastic protobuf packets on an MQTT server/topic, rewrites them and posts them to another server/topic.

The relay decodes the `ServiceEnvelope` protobuf, decrypts the channel payload, applies
rewrite rules from a single `config.yaml`, then re-encrypts and republishes. Packets it
cannot decrypt still flow through — their envelope is rewritable and the encrypted payload
is passed along untouched.

Typical uses: renaming a channel between meshes, blurring or stripping positions before
they reach a public broker, dropping admin traffic, and narrowing a firehose down to the
ports you care about.

## Quick start

```bash
npm install
cp config.example.yaml config.yaml
$EDITOR config.yaml

npm run validate              # check the config without connecting
node src/cli.js simulate      # push a sample packet through the rules
npm start                     # run the relay
```

## Docker

The configuration is one file, mounted into the container at `/config/config.yaml`:

```bash
docker build -t mesh-mqtt-protobuf-relay .
docker run --rm --init \
  -v "$PWD/config.yaml:/config/config.yaml:ro" \
  mesh-mqtt-protobuf-relay
```

Or with the included compose file, which also picks up a `.env` for credentials:

```bash
cp .env.example .env
docker compose up -d
docker compose logs -f
```

`validate` and `simulate` work in the container too:

```bash
docker compose run --rm relay validate
```

The image runs as the non-root `node` user, keeps only production dependencies, and
shuts down cleanly on `SIGTERM`.

## Commands

| Command | What it does |
| --- | --- |
| `mesh-relay run` | Connect to both brokers and relay. The default command. |
| `mesh-relay run --dry-run` | Decode and rewrite, but print `topic base64` to stdout instead of publishing. Never connects to the destination. |
| `mesh-relay validate` | Parse and check `config.yaml`, print what it resolves to. |
| `mesh-relay simulate` | Push one packet through the rules and show it before and after, plus the topic and bytes that would be published. |

`simulate` generates a sample packet by default (`--port`, `--channel`), or takes a real
one with `--payload <base64>` / `--payload @file` — for example something captured with
`run --dry-run`.

All commands take `-c/--config` (or `RELAY_CONFIG`) and `--log-level` / `--log-format`.

## Configuration

Everything lives in `config.yaml`. See [config.example.yaml](config.example.yaml) for a
fully commented version; the short form is:

```yaml
source:
  broker:
    url: mqtt://mqtt.meshtastic.org:1883
    username: ${SOURCE_MQTT_USER}
    password: ${SOURCE_MQTT_PASS}
  topics: [ msh/US/2/e/+/+ ]
  keys:
    "*": AQ==

destination:
  broker:
    url: mqtt://localhost:1883
  topic: "{{ topic.root }}/{{ topic.version }}/{{ topic.type }}/{{ envelope.channel_id }}/{{ envelope.gateway_id }}"
  encrypt: true
  keys:
    "*": AQ==

rules:
  - name: rename channel
    match: { envelope.channel_id: LongFast }
    actions:
      - set: { envelope.channel_id: Relayed }
```

Any string may reference the environment as `${VAR}`, `${VAR:-fallback}` or
`${VAR:?message}`, so credentials stay out of the file. Unknown keys are rejected rather
than ignored, so typos surface at startup instead of silently doing nothing.

Both brokers accept `username`, `password`, `client_id`, `clean`, `keepalive`,
`reconnect_period`, `connect_timeout`, `protocol_version`, and a `tls` block with
`ca_file` / `cert_file` / `key_file` / `reject_unauthorized` for `mqtts://` and `wss://`.

### Channel keys

`keys` maps a Meshtastic channel name to its PSK, as base64 (what the apps show) or
`0x`-prefixed hex. `AQ==` is the default key every stock device ships with. `"*"` is the
fallback for channels with no entry of their own. Set `try_all_keys: true` on the source
to brute force every configured key against packets whose channel name you do not control.

Source and destination have separate key sets, so the relay can move traffic from one
channel PSK to another. With `destination.encrypt: false` the payload is published as a
plaintext `Data` message instead.

## Rewrite rules

Rules run top to bottom. Every rule whose `match` holds fires, and later rules see the
edits earlier ones made.

### What a rule can address

| Path | Contents |
| --- | --- |
| `topic.*` | `root`, `version`, `type`, `channel`, `gateway` parsed from the source topic |
| `envelope.*` | `channel_id`, `gateway_id` — the plaintext MQTT wrapper |
| `packet.*` | `from`, `to`, `id`, `channel`, `hop_limit`, `hop_start`, `rx_time`, `rx_snr`, `rx_rssi`, `via_mqtt`, … |
| `data.*` | `portnum`, `want_response`, `dest`, `source`, `request_id`, … |
| `payload.*` | Fields of the port's own message: `payload.latitude_i`, `payload.long_name`, `payload.text`, … |
| `meta.*` | `encrypted`, `decrypted`, `payload_type` — how the packet arrived |

Proto and camelCase spellings both work (`payload.latitude_i` and `payload.latitudeI`),
and array elements take either `payload.neighbors[0].node_id` or `payload.neighbors.0.node_id`.

Payloads are decoded per portnum — Position, User, Telemetry, Waypoint, NeighborInfo,
MapReport, RouteDiscovery, AdminMessage and more; text ports land on `payload.text`.
Ports the relay does not know stay opaque and are relayed byte for byte.

### Matching

A bare value means equality. Otherwise use an operator:

```yaml
match:
  data.portnum: POSITION_APP
  packet.from: { in: [287454020, 305419896] }
  envelope.channel_id: { regex: "^Long" }
  packet.rx_snr: { lt: -12 }
  payload.altitude: { exists: true }
  any:
    - { topic.channel: LongFast }
    - { topic.channel: MediumFast }
```

Operators: `eq` `ne` `in` `nin` `regex` `gt` `gte` `lt` `lte` `contains` `starts_with`
`ends_with` `empty` `exists`. Groupings: `all` `any` `none` `not`. An omitted `match`
matches everything.

### Actions

| Action | Effect |
| --- | --- |
| `set` | Assign values. Templates allowed. |
| `default` | Assign only where the field is missing. |
| `remove` | Delete fields, so they are absent on the wire rather than zeroed. |
| `round` | Quantise a number to a step — the usual way to blur a position. |
| `topic` | Override the destination topic for this packet. |
| `drop` | Discard the packet and stop. |
| `stop` | Keep the packet but run no further rules. |

Values support `{{ path }}` templates with the filters `hex`, `lower`, `upper`, `trim`,
`slug`, `string` and `number`. A string that is nothing but one expression keeps its type,
so `hop_limit: "{{ packet.hop_start }}"` stays a number.

### `set` has to match the port, `remove` does not

`remove` and `round` are no-ops on a field that is not there, so they can point at any
port. `set` is different: assigning a field the port's own message does not have fails
when the packet is re-encoded, and that packet is dropped.

Each portnum has its own payload message, and they do not share field names. Position
carries `precision_bits`; MapReport calls the same idea `position_precision`; Telemetry has
neither. So a single rule cannot set precision across all three:

```yaml
# wrong - Telemetry and MapReport have no precision_bits, and both get dropped
- name: coarsen
  match: { data.portnum: { in: [POSITION_APP, TELEMETRY_APP, MAP_REPORT_APP] } }
  actions:
    - set: { payload.precision_bits: 12 }
```

Scope each `set` to the ports that have the field, and let `remove`/`round` span the rest.
When one does slip through, the error names the rule, the path, the message type and the
port, and lists what the message does have:

```
rule "coarsen" set payload.precision_bits, but meshtastic.Telemetry (TELEMETRY_APP)
has no such field. It has: time, device_metrics, environment_metrics, ...
```

`mesh-relay simulate --port TELEMETRY_APP` surfaces this before you deploy. At runtime the
packet is dropped and counted in `failed`, not crashed on.

### Recipes

Blur positions to roughly a kilometre and drop the identifying extras:

```yaml
- name: coarsen position
  match: { data.portnum: POSITION_APP }
  actions:
    - round: { payload.latitude_i: 1000000, payload.longitude_i: 1000000 }
    - remove: [ payload.altitude, payload.ground_speed, payload.sats_in_view ]
    - set: { payload.precision_bits: 12 }
```

Keep only the ports you want (allowlist):

```yaml
- name: keep telemetry and text
  match: { data.portnum: { in: [TELEMETRY_APP, TEXT_MESSAGE_APP] } }
  actions: [ { stop: true } ]
- name: drop everything else
  actions: [ { drop: true } ]
```

Fan a channel out to its own topic tree:

```yaml
- name: route by channel
  actions:
    - topic: "relay/{{ envelope.channel_id | slug }}/{{ packet.from | hex }}"
```

## How a packet flows

```
source broker
  -> ServiceEnvelope decoded
  -> payload decrypted with source keys      (skipped if no key matches)
  -> payload decoded by portnum
  -> rules matched and applied in order
  -> payload re-encoded, re-encrypted with destination keys
  -> MeshPacket.channel rehashed for the new channel name
  -> destination topic rendered
  -> destination broker
```

An untouched packet re-encodes to byte-identical output, which the test suite asserts.

`rehash_channel` keeps `MeshPacket.channel` — the hash of channel name and PSK — consistent
after a rename, so anything downstream that rebroadcasts to LoRa stays coherent. Turn it
off to preserve the original value.

The relay logs counters (`received`, `unparseable`, `undecryptable`, `dropped`,
`published`, `failed`) every five minutes and on shutdown.

## Development

```bash
npm test          # 78 tests, including an end-to-end run against an in-process broker
```

Layout:

```
src/cli.js               commands and argument handling
src/relay.js             source -> decode -> rules -> encode -> destination
src/config/              YAML loading, ${ENV} expansion, validation
src/meshtastic/          protobuf codec, AES-CTR channel crypto, topics, portnum registry
src/mqtt/client.js       broker connection lifecycle
src/rules/               path access, matchers, actions, the pipeline
```

## Notes

- Direct messages encrypted with Meshtastic's PKI (`pki_encrypted`) use per-node keys the
  relay does not hold. They are detected and relayed opaquely rather than mangled.
- Re-encryption reuses the packet's own id and sender as the AES-CTR nonce, matching the
  firmware. Republishing a rewritten packet under the same key and id means two different
  ciphertexts share a keystream, so prefer a distinct destination key when the source is
  a public broker.
- Consider what you are republishing. Relaying a private mesh onto a public broker exposes
  it; the `remove`, `round` and `drop` actions exist to make that a deliberate choice.
- `@meshtastic/protobufs`, the upstream protocol definitions, is GPLv3 while this project
  is MIT. Distributing a combined binary or image may oblige you to GPL terms — worth a
  look before shipping this to others.

## License

MIT — see [LICENSE](LICENSE).
