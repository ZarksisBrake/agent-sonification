// All timing, including capture and phrase changes, follows the audio clock.
const RATE = 48000;
const LANES = 7;
const RAMP = 384; // 8 ms
const SPLICE = 144;
const LIMIT = RATE * 120;
const HEADER = 44;
const BYTES = 6; // Two signed 24-bit samples per frame.
const CAPACITY = HEADER + BYTES * LIMIT;
const { abs, max, round, tanh } = Math;
const { isFinite: finite } = Number;
const GROWABLE = typeof ArrayBuffer.prototype.resize === 'function' &&
  typeof ArrayBuffer.prototype.transferToFixedLength === 'function';
const taper = Float32Array.from({ length: SPLICE }, (_, i) =>
  0.5 + 0.5 * Math.cos(Math.PI * i / SPLICE));

class Capture {
  constructor() {
    // Reserve at most two minutes. Grow in one-second steps where available.
    const buffer = GROWABLE
      ? new ArrayBuffer(HEADER + RATE * BYTES, { maxByteLength: CAPACITY })
      : new ArrayBuffer(CAPACITY);
    this.pcm = new Uint8Array(buffer, HEADER);
    this.frames = 0;
  }

  write(left, right) {
    const p = this.pcm;
    const i = BYTES * this.frames;
    if (i === p.length) p.buffer.resize(p.buffer.byteLength + RATE * BYTES);
    const a = round(left * 8388607);
    const b = round(right * 8388607);
    p[i] = a;
    p[i + 1] = a >> 8;
    p[i + 2] = a >> 16;
    p[i + 3] = b;
    p[i + 4] = b >> 8;
    p[i + 5] = b >> 16;
    this.frames++;
  }

  finish() {
    const size = BYTES * this.frames;
    const n = HEADER + size;
    const buffer = this.pcm.buffer;
    const v = new DataView(buffer);
    v.setUint32(0, 0x52494646); // RIFF
    v.setUint32(4, n - 8, true);
    v.setUint32(8, 0x57415645); // WAVE
    v.setUint32(12, 0x666d7420); // fmt
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 2, true);
    v.setUint32(24, RATE, true);
    v.setUint32(28, RATE * BYTES, true);
    v.setUint16(32, BYTES, true);
    v.setUint16(34, 24, true);
    v.setUint32(36, 0x64617461); // data
    v.setUint32(40, size, true);
    if (GROWABLE) return buffer.transferToFixedLength(n);
    return buffer.byteLength === n ? buffer : buffer.slice(0, n);
  }
}

class Mixer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = null;
    this.pending = null;
    this.capture = null;
    this.frame = 0;
    this.meter = 0;
    this.gain = new Float64Array(LANES);
    this.target = new Float64Array(LANES);
    this.setLevels(Array(LANES).fill(1));
    this.lastL = this.lastR = 0;
    this.fromL = this.fromR = 0;
    this.splice = 0;
    this.port.onmessage = ({ data }) => this.command(data);
  }

  setLevels(levels) {
    if (levels?.length !== LANES) return;
    let energy = 0;
    for (let i = 0; i < LANES; i++) {
      const v = levels[i];
      const x = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
      this.target[i] = x;
      energy += x * x;
    }
    // Use one trim for both channels. Fade to the combined targets together.
    const trim = 0.48 * Math.sqrt(2 / Math.max(2, energy));
    for (let i = 0; i < LANES; i++) this.target[i] *= trim;
    this.ramp = RAMP;
  }

  command(m) {
    switch (m?.type) {
      case 'phrase': {
        const { tracks, seq } = m;
        const n = tracks?.[0]?.length;
        if (!Array.isArray(tracks) || tracks.length !== LANES || !n || n % 2) return;
        for (let i = 0; i < LANES; i++) {
          if (!(tracks[i] instanceof Float32Array) || tracks[i].length !== n) return;
        }
        const phrase = { tracks, seq, frames: n / 2, levels: m.levels };
        if (this.active) this.pending = phrase;
        else {
          this.active = phrase;
          this.frame = 0;
          this.splice = 0;
          this.ramp = RAMP;
        }
        break;
      }
      case 'mix':
        this.setLevels(m.levels);
        break;
      case 'record':
        if (m.on === false) this.finish();
        else if (m.on === true && this.active && !this.capture) {
          this.capture = new Capture();
          this.port.postMessage({ type: 'recording' });
        }
        break;
      case 'stop':
        this.finish();
        this.active = this.pending = null;
        this.frame = this.meter = 0;
        this.gain.fill(0);
        this.bridge();
        this.tick();
        break;
    }
  }

  finish() {
    if (!this.capture) return;
    const buffer = this.capture.finish();
    this.capture = null;
    this.port.postMessage({ type: 'wav', buffer }, [buffer]);
  }

  tick() {
    const position = this.active ? this.frame / this.active.frames : 0;
    this.port.postMessage({ type: 'tick', position, frames: this.capture?.frames ?? -1 });
  }

  bridge() {
    this.fromL = this.lastL;
    this.fromR = this.lastR;
    this.splice = SPLICE;
  }

  process(_inputs, outputs) {
    const [left, right] = outputs[0];
    if (!right) return true;
    const gain = this.gain;
    for (let k = 0; k < left.length; k++) {
      let l = 0, r = 0;
      if (this.active) {
        if (this.frame >= this.active.frames) {
          // A late worker leaves the current phrase looping on its own clock.
          this.active = this.pending ?? this.active;
          this.pending = null;
          this.frame = 0;
        }
        const start = this.frame === 0;
        if (start) {
          // Install replay mutes before sample zero, even in a sleeping tab.
          if (this.active.levels) {
            this.setLevels(this.active.levels);
            for (let i = 0; i < LANES; i++) if (this.target[i] === 0) gain[i] = 0;
          }
          this.port.postMessage({ type: 'start', seq: this.active.seq });
        }
        const j = this.frame++ * 2;
        const tracks = this.active.tracks;
        for (let i = 0; i < LANES; i++) {
          if (this.ramp) gain[i] += (this.target[i] - gain[i]) / this.ramp;
          const track = tracks[i];
          l += track[j] * gain[i];
          r += track[j + 1] * gain[i];
        }
        if (this.ramp) this.ramp--;
        if (!finite(l)) l = 0;
        if (!finite(r)) r = 0;
        const peak = max(abs(l), abs(r));
        if (peak > 0.72) {
          const g = (0.72 + 0.21 * tanh((peak - 0.72) / 0.21)) / peak;
          l *= g;
          r *= g;
        }
        // Leave matching seams alone. At a discontinuity bridge from the
        // preceding output sample without replaying the previous downbeat.
        if (start && max(abs(l - this.lastL), abs(r - this.lastR)) > 0.001) {
          this.bridge();
        }
      } else if (!this.splice) {
        left.fill(0, k);
        right.fill(0, k);
        break;
      }
      if (this.splice) {
        const w = taper[SPLICE - this.splice--];
        l += (this.fromL - l) * w;
        r += (this.fromR - r) * w;
      }
      left[k] = l;
      right[k] = r;
      this.lastL = left[k];
      this.lastR = right[k];
      // Record the actual float32 output, including fader ramps and limiting.
      if (this.capture) {
        this.capture.write(left[k], right[k]);
        if (this.capture.frames === LIMIT) this.finish();
      }
      if (this.active && ++this.meter === 3840) {
        this.meter = 0;
        this.tick();
      }
    }
    return true;
  }
}

registerProcessor('mixer', Mixer);
