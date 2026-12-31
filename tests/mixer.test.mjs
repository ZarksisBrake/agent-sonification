// Exercise the real processor with a virtual audio clock and synthetic stereo PCM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../web/mixer.js', import.meta.url), 'utf8');
const rate = 48000;
const frames = bpm => Math.round(16 * 60 * rate / bpm);
const solo = i => Array.from({ length: 7 }, (_, j) => Number(i === j));

function device() {
  const messages = [];
  class Processor {
    constructor() {
      this.port = { postMessage(m, transfer = []) {
        messages.push(structuredClone(m, { transfer }));
      } };
    }
  }
  let mixer;
  runInNewContext(source, {
    AudioWorkletProcessor: Processor, Float32Array,
    registerProcessor(name, Mixer) {
      assert.equal(name, 'mixer');
      mixer = new Mixer();
    },
  });
  const send = data => mixer.port.onmessage({ data });
  const read = type => messages.filter(m => m.type === type);
  const block = [[new Float32Array(128), new Float32Array(128)]];
  function run(n, observe) {
    for (let offset = 0; offset < n; offset += 128) {
      const remaining = n - offset;
      const outputs = remaining >= 128 ? block : [block[0].map(x => x.subarray(0, remaining))];
      assert.equal(mixer.process([], outputs), true);
      if (observe) observe(...outputs[0], offset);
    }
  }
  function phrase(seq, bpm, value) {
    const pair = new Float32Array(frames(bpm) * 2);
    for (let j = 0; j < pair.length; j += 2) {
      pair[j] = value;
      pair[j + 1] = -value * 0.5;
    }
    send({ type: 'phrase', seq, tracks: Array(7).fill(pair) });
  }
  return { send, read, run, phrase };
}

function checkWav(buffer, count) {
  assert.ok(buffer instanceof ArrayBuffer);
  assert.ok(!buffer.resizable);
  const b = Buffer.from(buffer);
  assert.equal(b.length, 44 + count * 6);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(4), b.length - 8);
  assert.equal(b.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(b.readUInt32LE(16), 16);
  assert.equal(b.readUInt16LE(20), 1);
  assert.equal(b.readUInt16LE(22), 2);
  assert.equal(b.readUInt32LE(24), rate);
  assert.equal(b.readUInt32LE(28), rate * 6);
  assert.equal(b.readUInt16LE(32), 6);
  assert.equal(b.readUInt16LE(34), 24);
  assert.equal(b.toString('ascii', 36, 40), 'data');
  assert.equal(b.readUInt32LE(40), count * 6);
  return b.subarray(44);
}

test('replay mutes are effective before the first stereo frame, also on the next phrase', () => {
  const { send, run } = device();
  const signal = new Float32Array(1024).fill(.75);
  const tracks = Array(7).fill(signal);
  send({type:'mix', levels:Array(7).fill(1)});
  send({type:'phrase', tracks, levels:solo(-1), seq:0});
  const silent = (a,b) => { assert.ok(a.every(x=>!x) && b.every(x=>!x)); };
  run(512, silent);
  send({type:'phrase', tracks, levels:solo(3), seq:1});
  run(511);
  run(1, a => assert.ok(a[0] > 0));
  // A final silent frame avoids a de-click tail crossing the boundary.
  const next = signal.slice();
  next.fill(0, 1022);
  send({type:'phrase', tracks:Array(7).fill(next), levels:solo(2), seq:2});
  run(512);
  send({type:'phrase', tracks, levels:solo(-1), seq:3});
  run(512, silent);
});

test('one pending phrase, changed BPM, late repeat and exact stereo capture', () => {
  const { send, read, run, phrase } = device();
  send({ type: 'mix', levels: solo(3) });
  phrase(0, 128, 0.5);
  run(1024);
  send({ type: 'record', on: true });
  send({ type: 'record', on: true });
  phrase(1, 100, 0.3);
  phrase(2, 160, -0.5);
  const edge = frames(128) - 1024;
  const n = edge + 2 * frames(160) + 2765;
  const out = new Float32Array(2 * n);
  function save(base) {
    return (left, right, at) => {
      for (let i = 0; i < left.length; i++) {
        const j = 2 * (base + at + i);
        out[j] = left[i];
        out[j + 1] = right[i];
      }
    };
  }
  // The transition occurs inside a 128-frame render quantum.
  const first = edge + frames(160) + 576;
  run(first, save(0));
  phrase(3, 80, 0.25);
  run(n - first, save(first));
  send({ type: 'record', on: false });
  send({ type: 'record', on: false });
  assert.deepEqual(read('start').map(m => m.seq), [0, 2, 2, 3]);
  assert.equal(read('recording').length, 1);
  assert.equal(read('wav').length, 1);
  const pcm = checkWav(read('wav')[0].buffer, n);
  for (let i = 0; i < out.length; i++) {
    const error = Math.abs(pcm.readIntLE(3 * i, 3) / 8388607 - out[i]);
    if (error > 6e-8) assert.fail('PCM differs at sample ' + i);
  }
  const at = i => out[2 * i];
  assert.ok(Math.abs(at(edge - 1) - 0.24) < 1e-6);
  assert.ok(Math.abs(at(edge + 192) + 0.24) < 1e-6);
  const next = edge + 2 * frames(160);
  assert.ok(Math.abs(at(next - 1) + 0.24) < 1e-6);
  assert.ok(Math.abs(at(next + 192) - 0.12) < 1e-6);
  for (const pos of [edge, next]) {
    for (let i = pos; i < pos + 192; i++) assert.ok(Math.abs(at(i) - at(i - 1)) < 0.006);
  }
  const ticks = read('tick');
  const hz = ticks.length * rate / n;
  assert.ok(hz >= 10 && hz <= 15);
  assert.ok(ticks.every(m => m.position >= 0 && m.position <= 1 && m.frames >= 0));
  assert.ok(ticks.every((m, i) => !i || m.frames > ticks[i - 1].frames));
  run(4800, left => assert.ok(Math.abs(left[0] - 0.12) < 1e-6));
  assert.equal(read('tick').at(-1).frames, -1);
});

test('all seven faders, silent and solo levels, limiter, stop and restart', () => {
  const { send, read, run, phrase } = device();
  const tracks = Array.from({ length: 7 }, (_, i) => {
    const a = new Float32Array(2 * frames(160));
    for (let j = 0; j < a.length; j += 2) {
      a[j] = (i + 1) / 7;
      a[j + 1] = -0.4 * a[j];
    }
    return a;
  });
  send({ type: 'phrase', seq: 4, tracks });
  let last = 0;
  const monitor = (left, right) => {
    for (let i = 0; i < left.length; i++) {
      assert.ok(Math.abs(left[i] - last) < 0.006);
      assert.ok(Math.abs(left[i] * 0.4 + right[i]) < 1e-6);
      last = left[i];
    }
  };
  for (let i = 0; i < 7; i++) {
    send({ type: 'mix', levels: solo(i) });
    run(512, monitor);
    assert.ok(Math.abs(last - 0.48 * (i + 1) / 7) < 1e-6);
  }
  send({ type: 'mix', levels: Array(7).fill(0) });
  run(768, monitor);
  assert.equal(last, 0);
  send({ type: 'mix', levels: Array(7).fill(1) });
  run(512, monitor);
  assert.ok(last > 0.72 && last < 0.93);
  send({ type: 'record', on: true });
  phrase(5, 80, 0.4);
  run(5287);
  send({ type: 'stop' });
  const pcm = checkWav(read('wav')[0].buffer, 5287);
  assert.equal(pcm.readIntLE(0, 3), Math.round(last * 8388607));
  run(1024);
  run(256, (l, r) => assert.ok(!l.some(Boolean) && !r.some(Boolean)));
  assert.equal(read('tick').at(-1).position, 0);
  phrase(6, 160, 1);
  run(frames(160) + 1);
  assert.deepEqual(read('start').map(m => m.seq), [4, 6, 6]);
  assert.equal(read('wav').length, 1);
});

test('a live fader move and silent interval are printed into stereo PCM', () => {
  const { send, run, read } = device();
  const samples = new Float32Array(frames(128) * 2);
  for (let i = 0; i < samples.length / 2; i++) {
    samples[2 * i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / rate);
    samples[2 * i + 1] = 0.25 * Math.cos(2 * Math.PI * 880 * i / rate);
  }
  const tracks = Array(7).fill(samples);
  const incomplete = tracks.slice();
  delete incomplete[4];
  send({ type: 'phrase', seq: 7, tracks: incomplete });
  send({ type: 'phrase', seq: 8, tracks });
  send({ type: 'mix', levels: solo(0) });
  run(512);
  send({ type: 'record', on: true });
  for (const level of [1, 0, 0.5]) {
    send({ type: 'mix', levels: [level, 0, 0, 0, 0, 0, 0] });
    run(2048);
  }
  send({ type: 'stop' });
  assert.deepEqual(read('start').map(m => m.seq), [8]);
  const pcm = checkWav(read('wav')[0].buffer, 6144);
  for (let i = 0; i < 6144; i++) {
    const gain = i < 2048 ? 1 : i < 4096 ? Math.max(0, 1 - (i - 2047) / 384) :
      0.5 * Math.min(1, (i - 4095) / 384);
    for (let c = 0; c < 2; c++) {
      const expected = samples[(i + 512) * 2 + c] * 0.48 * gain;
      assert.ok(Math.abs(pcm.readIntLE(6 * i + 3 * c, 3) / 8388607 - expected) < 8e-8);
    }
  }
});

test('120-second limit ends only the recording', () => {
  const { send, read, run, phrase } = device();
  phrase(0, 80, 1);
  send({ type: 'record', on: true });
  run(rate * 120 + 128);
  assert.equal(read('wav').length, 1);
  const pcm = checkWav(read('wav')[0].buffer, rate * 120);
  const peak = pcm.readIntLE(pcm.length - 6, 3) / 8388607;
  assert.ok(peak > 0.72 && peak < 0.930001);
  assert.equal(read('start').length, 11);
  send({ type: 'record', on: true });
  run(3072);
  send({ type: 'stop' });
  assert.equal(read('wav').length, 2);
  checkWav(read('wav')[1].buffer, 3072);
});
