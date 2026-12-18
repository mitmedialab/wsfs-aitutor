/**
 * A beat, played: every sound synthesized with WebAudio, no samples.
 *
 * A lookahead scheduler: every 25 ms it schedules whatever steps fall in the
 * next tenth of a second, reading the beat AS IT IS NOW for each one -- so a
 * step somebody toggles, here or in another tab, is heard the next time the
 * playhead reaches it. The step being heard is reported for a playhead.
 *
 * Each browser plays on its own; nothing about playing is in the file.
 *
 * Never throws for want of audio: without an AudioContext (or one the
 * browser will not start) it keeps time silently, so the playhead still
 * moves.
 */
import { isDrum, semitones, ROOTS, type Beat, type Sound } from "./format";

const LOOKAHEAD = 0.1;
const TICK = 25;
const MASTER = 0.6;

/** The MIDI note a melodic sound starts its scale from: bass low, the rest an octave or two up. */
const BASE: Record<Sound, number> = { kick: 0, snare: 0, hat: 0, clap: 0, bass: 36, lead: 60, pluck: 60 };

const frequency = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

type Clock = { now: () => number; context?: AudioContext };

/**
 * Plays one beat in this browser, step by step, reading it afresh for every
 * step (see the top of this file).
 *
 * @example
 * const player = new Player(() => doc.value, (step) => (playhead = step));
 * button.onclick = () => (player.playing ? player.stop() : player.start());
 */
export class Player {
  #read: () => Beat;
  #onStep: (step: number | undefined) => void;
  #clock: Clock | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #frame: number | undefined;
  #next = 0;
  #step = 0;
  #queue: { step: number; at: number }[] = [];
  #noise: AudioBuffer | undefined;
  #master: GainNode | undefined;

  /**
   * @param read the beat as it is now; called for every step scheduled
   * @param onStep the step being heard, as it is heard; `undefined` once stopped
   */
  constructor(read: () => Beat, onStep: (step: number | undefined) => void) {
    this.#read = read;
    this.#onStep = onStep;
  }

  /** Whether it is playing: from `start` until `stop`. */
  get playing() {
    return this.#timer !== undefined;
  }

  /** Start from the top. Call from a click: browsers start audio only for a gesture. */
  async start() {
    if (this.playing) return;
    this.#clock ??= await this.#makeClock();
    this.#step = 0;
    this.#next = this.#clock.now() + 0.05;
    this.#queue = [];
    this.#timer = setInterval(() => this.#schedule(), TICK);
    this.#schedule();
    const draw = () => {
      if (!this.playing || !this.#clock) return;
      const now = this.#clock.now();
      let current: number | undefined;
      while (this.#queue.length > 0 && this.#queue[0].at <= now) current = this.#queue.shift()!.step;
      if (current !== undefined) this.#onStep(current);
      this.#frame = requestAnimationFrame(draw);
    };
    this.#frame = requestAnimationFrame(draw);
  }

  /** Stop at once, and say no step is being heard. */
  stop() {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#timer = undefined;
    this.#frame = undefined;
    this.#queue = [];
    this.#onStep(undefined);
  }

  /** Stop, and let the browser's audio go. */
  destroy() {
    this.stop();
    void this.#clock?.context?.close().catch(() => {});
  }

  async #makeClock(): Promise<Clock> {
    const silent = (): Clock => {
      const origin = performance.now();
      return { now: () => (performance.now() - origin) / 1000 };
    };
    try {
      const Context = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Context) return silent();
      const context = new Context();
      if (context.state !== "running")
        await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 300))]);
      if (context.state !== "running") {
        void context.close().catch(() => {});
        return silent();
      }
      this.#master = context.createGain();
      this.#master.gain.value = MASTER;
      this.#master.connect(context.destination);
      const length = Math.floor(context.sampleRate * 0.5);
      this.#noise = context.createBuffer(1, length, context.sampleRate);
      const data = this.#noise.getChannelData(0);
      for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
      return { now: () => context.currentTime, context };
    } catch {
      return silent();
    }
  }

  #schedule() {
    const clock = this.#clock;
    if (!clock) return;
    const beat = this.#read();
    const seconds = 60 / beat.tempo / 4;
    while (this.#next < clock.now() + LOOKAHEAD) {
      const step = this.#step % Math.max(1, beat.length);
      this.#queue.push({ step, at: this.#next });
      if (clock.context)
        for (const track of beat.tracks) {
          const value = track.steps[step];
          if (track.mute || track.volume <= 0 || value === null || value === 0 || value === undefined) continue;
          try {
            this.#play(clock.context, track.sound, track.volume, this.#next, seconds, isDrum(track.sound) ? 0 : semitones(beat.scale, value) + ROOTS.indexOf(beat.root));
          } catch {
            // A sound that will not play is not worth stopping the rest for.
          }
        }
      this.#next += seconds;
      this.#step = step + 1;
    }
  }

  #envelope(context: AudioContext, at: number, volume: number, attack: number, decay: number) {
    const gain = context.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, volume), at + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + attack + decay);
    gain.connect(this.#master ?? context.destination);
    return gain;
  }

  #noiseFrom(context: AudioContext, at: number, length: number) {
    const source = context.createBufferSource();
    source.buffer = this.#noise ?? null;
    source.start(at);
    source.stop(at + length);
    return source;
  }

  #play(context: AudioContext, sound: Sound, volume: number, at: number, step: number, semis: number) {
    switch (sound) {
      case "kick": {
        const osc = context.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(150, at);
        osc.frequency.exponentialRampToValueAtTime(40, at + 0.12);
        osc.connect(this.#envelope(context, at, volume, 0.003, 0.35));
        osc.start(at);
        osc.stop(at + 0.4);
        return;
      }
      case "snare": {
        const filter = context.createBiquadFilter();
        filter.type = "highpass";
        filter.frequency.value = 1000;
        this.#noiseFrom(context, at, 0.2).connect(filter);
        filter.connect(this.#envelope(context, at, volume * 0.7, 0.002, 0.18));
        const tone = context.createOscillator();
        tone.type = "triangle";
        tone.frequency.value = 180;
        tone.connect(this.#envelope(context, at, volume * 0.5, 0.002, 0.08));
        tone.start(at);
        tone.stop(at + 0.1);
        return;
      }
      case "hat": {
        const filter = context.createBiquadFilter();
        filter.type = "highpass";
        filter.frequency.value = 7000;
        this.#noiseFrom(context, at, 0.06).connect(filter);
        filter.connect(this.#envelope(context, at, volume * 0.4, 0.001, 0.05));
        return;
      }
      case "clap": {
        const filter = context.createBiquadFilter();
        filter.type = "bandpass";
        filter.frequency.value = 1500;
        filter.Q.value = 0.8;
        filter.connect(this.#master ?? context.destination);
        for (const offset of [0, 0.012, 0.024]) {
          const gain = context.createGain();
          gain.gain.setValueAtTime(0.0001, at + offset);
          gain.gain.exponentialRampToValueAtTime(volume * 0.8, at + offset + 0.002);
          gain.gain.exponentialRampToValueAtTime(0.0001, at + offset + (offset === 0.024 ? 0.15 : 0.01));
          this.#noiseFrom(context, at + offset, 0.16).connect(gain);
          gain.connect(filter);
        }
        return;
      }
      case "bass":
      case "lead":
      case "pluck": {
        const osc = context.createOscillator();
        osc.type = sound === "bass" ? "sawtooth" : sound === "lead" ? "square" : "triangle";
        osc.frequency.value = frequency(BASE[sound] + semis);
        const filter = context.createBiquadFilter();
        filter.type = "lowpass";
        filter.frequency.value = sound === "bass" ? 600 : 2500;
        filter.Q.value = sound === "bass" ? 5 : 1;
        osc.connect(filter);
        const length = sound === "pluck" ? 0.25 : step * 0.9;
        filter.connect(this.#envelope(context, at, volume * (sound === "lead" ? 0.25 : 0.5), 0.005, length));
        osc.start(at);
        osc.stop(at + length + 0.05);
        return;
      }
    }
  }
}
