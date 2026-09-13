# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A CLI that subscribes to Meshtastic protobuf packets on one MQTT broker, rewrites them
according to `config.yaml`, and republishes to another. Node 20+, ESM only, no build step.

## Commands

```bash
npm test                          # whole suite (node --test, auto-discovery)
node --test test/rules.test.js    # one file
node --test --test-name-pattern "coarsen"   # one test by name

npm run validate                  # parse config.yaml, print what it resolves to
node src/cli.js simulate --port TELEMETRY_APP   # one packet through the rules, before/after
node src/cli.js run --dry-run     # live source, prints "topic base64" instead of publishing
npm start                         # the relay
```

`npm test` must stay `node --test` with no path — passing `test/` makes the runner treat
the literal string as a filename on Windows and the suite fails to load.

There is no linter or formatter configured.

`simulate` is the main development loop for rule authoring: it never connects to a broker,
generates a sample packet for the chosen portnum, and prints the view before and after the
rules plus the topic and bytes that would be published. Use `--payload <base64>` or
`--payload @file` to replay a real packet captured from `run --dry-run`.

## Architecture

Flow, all in [src/relay.js](src/relay.js):

```
source broker -> decodePacket -> Pipeline.run -> encodePacket -> destination broker
```

### The packet view is the central abstraction

[src/meshtastic/packet.js](src/meshtastic/packet.js) turns a `ServiceEnvelope` into a plain
JSON object, rules mutate that object, and it is rebuilt into protobuf on the way out.
Nothing downstream of `decodePacket` touches protobuf message instances.

```
topic     parsed source topic      topic.root, topic.channel, topic.gateway
envelope  ServiceEnvelope wrapper  envelope.channel_id, envelope.gateway_id
packet    MeshPacket minus payload packet.from, packet.hop_limit, packet.rx_snr
data      Data header minus payload data.portnum (enum *name*, not number)
payload   decoded per portnum      payload.latitude_i, payload.text
meta      relay bookkeeping        meta.encrypted, meta.decrypted, meta.payloadKind
```

`packet` and `data` come from `toJson()` on their schemas, so they track upstream proto
changes automatically rather than being hand-listed. `payload` is decoded by portnum via
the registry in [src/meshtastic/portnums.js](src/meshtastic/portnums.js).

[src/rules/paths.js](src/rules/paths.js) resolves both spellings of every segment, so
config can say `payload.latitude_i` while protobuf-es hands us `latitudeI`. Writes prefer
an existing spelling and fall back to camelCase.

`meta.ciphertext` and `meta.opaquePayload` are deliberately **non-enumerable** (`stash()`),
so `JSON.stringify(view)` in logs and `simulate` stays clean. Do not convert them to
ordinary properties.

### Three kinds of "cannot decode", all relayed verbatim

1. **Unknown portnum** — `payloadKind: 'opaque'`, original payload bytes kept and re-sent.
2. **No matching key** — `data` stays `null`, ciphertext re-sent unchanged.
3. **`pki_encrypted`** — per-node keys the relay does not hold; detected and skipped early.

In all three the envelope (channel name, gateway) is still rewritable. `encodePacket`
branches on `view.data === null` for case 2. Breaking this silently corrupts traffic the
relay was never able to inspect.

### Crypto

[src/meshtastic/crypto.js](src/meshtastic/crypto.js) implements the firmware's AES-CTR
scheme. The 16-byte counter block is packet id (uint64 LE) + sender node (uint32 LE) +
extra nonce, matching `CryptoEngine::initNonce`. A one-byte PSK is shorthand for "default
key with the last byte bumped by N-1".

`MeshPacket.channel` is `xorHash(name) ^ xorHash(psk)`; `rehash_channel` recomputes it
after a rename so anything rebroadcasting to LoRa stays coherent.

Re-encryption reuses the packet's own id and sender, so republishing a rewritten packet
under the same key and id means two ciphertexts share a keystream. Prefer a distinct
destination key when the source is a public broker.

### Rules

[src/rules/engine.js](src/rules/engine.js) compiles rules at config load, not per packet —
unknown actions, operators and template filters are rejected at startup. Matchers live in
[match.js](src/rules/match.js), `{{ path | filter }}` in [template.js](src/rules/template.js).

`Pipeline.run()` returns a `writes` map recording which rule assigned which path. It is
threaded into `encodePacket({ writes })` purely so an encode failure can name the rule
responsible. If you add a call site for `encodePacket`, pass `result.writes`.

## Invariants worth not breaking

**An untouched packet re-encodes to byte-identical output.** Asserted in
[test/codec.test.js](test/codec.test.js). This is the proof that the codec is faithful
rather than merely round-tripping lossily — if it fails, the view is dropping or
reordering something.

**`remove` deletes, it does not zero.** `Position.latitude_i` is `optional`, so a removed
field is absent on the wire and a zeroed one is not. Tests cover the distinction.

**Config validation rejects unknown keys** at every level. A typo should fail at startup,
never silently do nothing.

## The `set` / `remove` asymmetry

The most common way a config goes wrong. `remove` and `round` are no-ops on an absent
field, so they can point at any port. `set` is not: assigning a field the port's payload
message does not have throws at re-encode, and the relay drops that packet and counts it
in `stats.failed`.

Portnums do not share payload field names. Position has `precision_bits`; MapReport calls
the same idea `position_precision`; Telemetry has neither. So one rule cannot set precision
across all three — scope each `set` to the ports that carry the field.

`assertFieldsExist` in packet.js checks payload, packet and data against the target schema
and produces the error naming the rule, path, message type and portnum.

### Ports carrying real coordinates

| Portnum | Message | Paths |
| --- | --- | --- |
| `POSITION_APP` (3) | Position | `latitude_i`, `longitude_i`, `altitude`, `altitude_hae`, `altitude_geoidal_separation` |
| `ADMIN_APP` (6) | AdminMessage | `set_fixed_position.*`, `set_config.device_ui.map_data.home.latitude`/`.longitude` (+ get/store twins) |
| `WAYPOINT_APP` (8) | Waypoint | `latitude_i`, `longitude_i` |
| `ATAK_PLUGIN` (72) | TAKPacket | `pli.latitude_i`, `pli.longitude_i`, `pli.altitude` |
| `MAP_REPORT_APP` (73) | MapReport | `latitude_i`, `longitude_i`, `altitude` |

Location-adjacent but not coordinates: Position's `ground_speed`, `ground_track`,
`sats_in_view`, `PDOP`/`HDOP`/`VDOP`, `gps_accuracy`, `precision_bits`; PLI's `speed` and
`course`; Waypoint's `name`/`description`; NeighborInfo's adjacency graph.

Not location despite the name: `User.long_name`, Telemetry's `position_dedup_drops`, and
AdminMessage's `gps_enabled` / `position_broadcast_secs` / `gps_format` config toggles.

## Dependency notes

`@meshtastic/protobufs` is **ESM-only** and built on `@bufbuild/protobuf` v2 — hence
`"type": "module"` throughout. It is also **GPLv3 while this project is MIT**; distributing
a combined image may pull you into GPL terms.

`aedes` (dev, test broker) v1 removed its default export. Use
`import { Aedes } from 'aedes'` and `await Aedes.createBroker()`.

## Conventions

Conventional Commits, since the message carries the semver intent (`feat(rules): …` for a
minor bump). Work has gone directly to `main` on this repo.

`config.yaml` and `.env` are gitignored and hold live credentials and channel names — only
`config.example.yaml` is tracked, and it doubles as the configuration reference. When
adding a config key, update the example's comments too.

`package.json` version and the hardcoded `.version()` in [src/cli.js](src/cli.js) must move
together.

## Known gaps

- **The Docker build has never been verified** — the daemon was unavailable when it was
  written. The production dependency set and file list were confirmed by installing
  `--omit=dev` into a clean directory and running the CLI, but `docker build` itself is
  untested.
- **`ATAK_PLUGIN_V2` (78) is not in the portnum registry**, so `TAKPacketV2` — which
  carries `latitude_i`, `longitude_i`, `altitude`, `speed`, `course` — is relayed opaque
  and byte-for-byte. A location-scrubbing config silently passes it through intact. Same
  applies to any unregistered port.
- **`envelope.*` is deliberately not field-validated**, unlike packet/data/payload, to
  leave room for stashing a value for a `topic` template. The cost is that a typo like
  `envelope.channel_name` silently does nothing.
- The default `destination.topic` template renders an invalid topic when the source topic
  is not Meshtastic-shaped (`topic.root` is null). Such packets are logged and counted in
  `failed`, not published.
