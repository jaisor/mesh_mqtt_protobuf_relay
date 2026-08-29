import assert from 'node:assert/strict';
import { test, describe } from 'node:test';

import { Pipeline } from '../src/rules/engine.js';
import { compileMatch } from '../src/rules/match.js';
import { getPath, hasPath, removePath, setPath } from '../src/rules/paths.js';
import { render } from '../src/rules/template.js';

const sample = () => ({
  topic: { root: 'msh/US', version: '2', type: 'e', channel: 'LongFast', gateway: '!a1b2c3d4' },
  envelope: { channelId: 'LongFast', gatewayId: '!a1b2c3d4' },
  packet: { from: 287454020, to: 4294967295, hopLimit: 3, rxSnr: 5.25 },
  data: { portnum: 'POSITION_APP' },
  payload: { latitudeI: 377749000, longitudeI: -1224194000, altitude: 30 },
  meta: { encrypted: true, decrypted: true },
});

describe('paths', () => {
  test('reads proto and camel spellings interchangeably', () => {
    const view = sample();
    assert.equal(getPath(view, 'payload.latitude_i'), 377749000);
    assert.equal(getPath(view, 'payload.latitudeI'), 377749000);
    assert.equal(getPath(view, 'payload.missing'), undefined);
  });

  test('indexes arrays with either syntax', () => {
    const view = { payload: { neighbors: [{ nodeId: 1 }, { nodeId: 2 }] } };
    assert.equal(getPath(view, 'payload.neighbors[1].node_id'), 2);
    assert.equal(getPath(view, 'payload.neighbors.0.node_id'), 1);
  });

  test('writes to the existing spelling and creates missing parents', () => {
    const view = sample();
    setPath(view, 'payload.latitude_i', 1);
    assert.equal(view.payload.latitudeI, 1);
    assert.ok(!('latitude_i' in view.payload));

    setPath(view, 'payload.new_field.nested', 'x');
    assert.deepEqual(view.payload.newField, { nested: 'x' });
  });

  test('distinguishes a missing field from a zero one', () => {
    const view = sample();
    setPath(view, 'payload.altitude', 0);
    assert.ok(hasPath(view, 'payload.altitude'));
    removePath(view, 'payload.altitude');
    assert.ok(!hasPath(view, 'payload.altitude'));
  });

  test('splices array elements rather than leaving holes', () => {
    const view = { list: [1, 2, 3] };
    removePath(view, 'list[1]');
    assert.deepEqual(view.list, [1, 3]);
  });
});

describe('templates', () => {
  test('a lone expression keeps the value type', () => {
    assert.equal(render('{{ packet.hop_limit }}', sample()), 3);
  });

  test('interpolates into surrounding text', () => {
    assert.equal(
      render('relay/{{ envelope.channel_id }}/{{ envelope.gateway_id }}', sample()),
      'relay/LongFast/!a1b2c3d4',
    );
  });

  test('applies filters', () => {
    assert.equal(render('{{ packet.from | hex }}', sample()), '!11223344');
    assert.equal(render('{{ envelope.channel_id | lower }}', sample()), 'longfast');
    assert.equal(render('{{ envelope.channel_id | slug }}', { envelope: { channelId: 'a b/c' } }), 'a_b_c');
  });

  test('renders a missing path as empty text', () => {
    assert.equal(render('x/{{ payload.nope }}', sample()), 'x/');
  });
});

describe('matchers', () => {
  const matches = (spec) => compileMatch(spec)(sample());

  test('a bare value means equality, across number and string forms', () => {
    assert.ok(matches({ 'data.portnum': 'POSITION_APP' }));
    assert.ok(matches({ 'packet.hop_limit': 3 }));
    assert.ok(matches({ 'packet.hop_limit': '3' }));
    assert.ok(!matches({ 'data.portnum': 'TELEMETRY_APP' }));
  });

  test('every listed path has to hold', () => {
    assert.ok(matches({ 'data.portnum': 'POSITION_APP', 'meta.decrypted': true }));
    assert.ok(!matches({ 'data.portnum': 'POSITION_APP', 'meta.decrypted': false }));
  });

  test('supports comparison and set operators', () => {
    assert.ok(matches({ 'packet.rx_snr': { gt: 0, lte: 5.25 } }));
    assert.ok(matches({ 'data.portnum': { in: ['POSITION_APP', 'TELEMETRY_APP'] } }));
    assert.ok(matches({ 'envelope.channel_id': { regex: '^Long' } }));
    assert.ok(matches({ 'envelope.channel_id': { starts_with: 'Long', ends_with: 'Fast' } }));
    assert.ok(matches({ 'packet.to': { ne: 1 } }));
  });

  test('exists asks about the field, not its value', () => {
    assert.ok(matches({ 'payload.altitude': { exists: true } }));
    assert.ok(matches({ 'payload.ground_speed': { exists: false } }));
  });

  test('groups conditions with any, none and not', () => {
    assert.ok(matches({ any: [{ 'data.portnum': 'NOPE_APP' }, { 'data.portnum': 'POSITION_APP' }] }));
    assert.ok(matches({ none: [{ 'data.portnum': 'ADMIN_APP' }] }));
    assert.ok(matches({ not: { 'data.portnum': 'ADMIN_APP' } }));
    assert.ok(!matches({ any: [{ 'data.portnum': 'ADMIN_APP' }] }));
  });

  test('an empty match block matches everything', () => {
    assert.ok(compileMatch(undefined)(sample()));
  });

  test('names the offending operator in the error', () => {
    assert.throws(() => compileMatch({ 'packet.to': { roughly: 1 } }), /unknown operator "roughly"/);
  });
});

describe('pipeline', () => {
  const run = (rules, view = sample()) => new Pipeline(rules).run(view);

  test('runs matching rules in order, each seeing the last one edits', () => {
    const result = run([
      { name: 'rename', match: { 'envelope.channel_id': 'LongFast' }, actions: [{ set: { 'envelope.channel_id': 'Relayed' } }] },
      { name: 'suffix', match: { 'envelope.channel_id': 'Relayed' }, actions: [{ set: { 'envelope.channel_id': '{{ envelope.channel_id }}-2' } }] },
    ]);
    assert.deepEqual(result.matched, ['rename', 'suffix']);
    assert.equal(result.view.envelope.channelId, 'Relayed-2');
  });

  test('removes location fields entirely', () => {
    const result = run([{
      match: { 'data.portnum': 'POSITION_APP' },
      actions: [{ remove: ['payload.latitude_i', 'payload.longitude_i', 'payload.altitude'] }],
    }]);
    assert.deepEqual(result.view.payload, {});
  });

  test('round quantises numbers and leaves absent fields alone', () => {
    const result = run([{
      actions: [{ round: { 'payload.latitude_i': 1000000, 'payload.missing': 10 } }],
    }]);
    assert.equal(result.view.payload.latitudeI, 378000000);
    assert.ok(!('missing' in result.view.payload));
  });

  test('default fills gaps without clobbering', () => {
    const result = run([{
      actions: [{ default: { 'packet.hop_limit': 7, 'payload.sats_in_view': 4 } }],
    }]);
    assert.equal(result.view.packet.hopLimit, 3);
    assert.equal(result.view.payload.satsInView, 4);
  });

  test('drop stops the packet and the rest of the rules', () => {
    const result = run([
      { name: 'block admin', match: { 'data.portnum': 'POSITION_APP' }, actions: [{ drop: true }] },
      { name: 'never reached', actions: [{ set: { 'envelope.channel_id': 'X' } }] },
    ]);
    assert.ok(result.dropped);
    assert.deepEqual(result.matched, ['block admin']);
    assert.equal(result.view.envelope.channelId, 'LongFast');
  });

  test('stop keeps the packet but skips later rules', () => {
    const result = run([
      { name: 'allow', match: { 'data.portnum': 'POSITION_APP' }, actions: [{ stop: true }] },
      { name: 'catch all', actions: [{ drop: true }] },
    ]);
    assert.ok(!result.dropped);
  });

  test('a rule can choose its own destination topic', () => {
    const result = run([{ actions: [{ topic: 'relay/{{ packet.from | hex }}' }] }]);
    assert.equal(result.topic, 'relay/!11223344');
  });

  test('skips rules marked enabled: false', () => {
    const result = run([{ name: 'off', enabled: false, actions: [{ drop: true }] }]);
    assert.ok(!result.dropped);
  });

  test('reports config mistakes with the rule that caused them', () => {
    assert.throws(() => new Pipeline([{ name: 'oops', actions: [{ frobnicate: 1 }] }]), /oops.*unknown action "frobnicate"/s);
    assert.throws(() => new Pipeline([{ name: 'oops', actions: [] }]), /oops.*no actions/s);
    assert.throws(() => new Pipeline([{ name: 'oops', acions: [] }]), /unknown key\(s\) acions/);
    assert.throws(() => new Pipeline([{ actions: [{ set: { 'a.b': '{{ x | nope }}' } }] }]), /unknown template filter "nope"/);
    assert.throws(() => new Pipeline([{ actions: [{ round: { 'a.b': -1 } }] }]), /positive number/);
    assert.throws(() => new Pipeline([{ actions: [{ set: {}, remove: [] }] }]), /exactly one action/);
  });
});
