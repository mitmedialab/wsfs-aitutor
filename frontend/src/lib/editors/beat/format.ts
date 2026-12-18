/**
 * A beat, `.beat`: a step sequencer's pattern, and how it is read.
 *
 *   {
 *     "title": "My first beat",
 *     "tempo": 96,
 *     "length": 16,
 *     "scale": "minor-pentatonic",
 *     "root": "A",
 *     "tracks": [
 *       { "id": "k1", "name": "Kick", "sound": "kick", "volume": 0.9, "mute": false,
 *         "steps": [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0] },
 *       { "id": "b1", "name": "Bass", "sound": "bass", "volume": 0.8, "mute": false,
 *         "steps": [0, null, null, null, 0, null, null, null, 3, null, null, null, 4, null, null, null] }
 *     ]
 *   }
 *
 * `tempo` is beats per minute; a step is a sixteenth note, `length` of them
 * to a loop. A DRUM track (kick, snare, hat, clap) has 1 where it hits and 0
 * where it does not. A MELODIC track (bass, lead, pluck) has, per step, a
 * scale degree -- 0 is the root, 1 the next note of the scale up, and so on
 * to 7, wrapping into the next octave -- or null for silence. The notes are
 * the scale's and nothing else, so nothing a beginner does sounds wrong.
 *
 * The title and a track's name are TEXT: two people typing in one merge
 * character by character. Everything else -- every step, the tempo, the
 * scale -- one side wins: two people toggling different steps both keep
 * theirs, and two setting one step leave one value, never a mixture.
 * Tracks are told apart by `id`, so two people moving one track at once
 * leave one track.
 */
import type { Format, JsonDocument } from "../../json/document";
import type { Json, Segment } from "../../json/parse";

/** Sounds whose steps are 1 (hit) or 0. */
export const DRUMS = ["kick", "snare", "hat", "clap"] as const;
/** Sounds whose steps are a scale degree 0 to 7, or null for silence. */
export const MELODIC = ["bass", "lead", "pluck"] as const;
/** A track's instrument: a drum or a melodic sound, each synthesized (`audio.ts`). */
export type Sound = (typeof DRUMS)[number] | (typeof MELODIC)[number];
/** Every sound, drums first: the order the editor offers them in. */
export const SOUNDS: Sound[] = [...DRUMS, ...MELODIC];

/** Whether a sound's steps are hits (1/0) rather than degrees. */
export const isDrum = (sound: Sound) => (DRUMS as readonly string[]).includes(sound);

/** Semitones above the root, per scale. */
export const SCALES = {
  "major-pentatonic": [0, 2, 4, 7, 9],
  "minor-pentatonic": [0, 3, 5, 7, 10],
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  blues: [0, 3, 5, 6, 7, 10],
} as const;
/** A scale's name in the file: a key of {@link SCALES}. */
export type Scale = keyof typeof SCALES;
/** Each scale's name as a person reads it. */
export const SCALE_NAMES: Record<Scale, string> = {
  "major-pentatonic": "Major pentatonic",
  "minor-pentatonic": "Minor pentatonic",
  major: "Major",
  minor: "Minor",
  blues: "Blues",
};

/** The notes a scale can start on, a semitone apart. */
export const ROOTS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
/** The note a beat's scale starts on: degree 0. */
export type Root = (typeof ROOTS)[number];

/** Degrees a melodic step can be: 0 (the root) up to 7. */
export const DEGREES = 8;
/** The loop lengths the editor offers, in steps. A file may say any whole number from 1 to 64. */
export const LENGTHS = [8, 16, 32] as const;

/** One sixteenth note of a track: 1 or 0 for a drum, a degree 0 to 7 or `null` for a melodic sound. */
export type Step = number | null;
/** One row of the grid, as {@link BEAT} reads it from the file. */
export type Track = {
  /** Tells tracks apart, so that two people moving one track at once leave one track. */
  id: string;
  /** What the person calls it. Text: typing in it merges character by character. */
  name: string;
  sound: Sound;
  /** 0 to 1. */
  volume: number;
  /** Silent while true, steps and all kept. */
  mute: boolean;
  /** Exactly `length` of them, as read: 1/0 for a drum, a degree or null for a melodic track. */
  steps: Step[];
  /**
   * Where it is in the file's list -- what a path says. Not always its place
   * here: junk in the list is skipped, and a second copy of an id waits to
   * be settled away.
   */
  at: number;
};
/** A `.beat` file, as {@link BEAT} reads it. */
export type Beat = {
  /** Text: typing in it merges character by character. */
  title: string;
  /** Beats per minute, 40 to 220. */
  tempo: number;
  /** Steps to a loop, 1 to 64; every track has exactly this many. */
  length: number;
  /** The scale melodic steps' degrees are notes of. */
  scale: Scale;
  root: Root;
  tracks: Track[];
};

/** A beat as it is written: tracks without their places in a list. */
export type WrittenBeat = Omit<Beat, "tracks"> & { tracks: Omit<Track, "at">[] };

/** A short random id for a new track. */
export const newId = () => Math.random().toString(36).slice(2, 8);

const NAMES: Record<Sound, string> = {
  kick: "Kick",
  snare: "Snare",
  hat: "Hi-hat",
  clap: "Clap",
  bass: "Bass",
  lead: "Lead",
  pluck: "Pluck",
};

/** A rest for a sound: 0 for a drum, null for a melody. */
export const rest = (sound: Sound): Step => (isDrum(sound) ? 0 : null);

/** A new track of `sound`, named after it: silent unless `steps` are given. */
export const newTrack = (sound: Sound, length = 16, steps?: Step[]): Omit<Track, "at"> => ({
  id: newId(),
  name: NAMES[sound],
  sound,
  volume: isDrum(sound) ? 0.9 : 0.7,
  mute: false,
  steps: steps ?? Array.from({ length }, () => rest(sound)),
});

const every = (length: number, hits: number[], value: Step = 1, otherwise: Step = 0) =>
  Array.from({ length }, (_, n) => (hits.includes(n) ? value : otherwise));

/** What a new beat starts as: a groove to change, not an empty grid to be afraid of. */
export const starter = (): WrittenBeat => ({
  title: "My first beat",
  tempo: 96,
  length: 16,
  scale: "minor-pentatonic",
  root: "A",
  tracks: [
    newTrack("kick", 16, every(16, [0, 4, 8, 12])),
    newTrack("snare", 16, every(16, [4, 12])),
    newTrack("hat", 16, every(16, [2, 6, 10, 14])),
    newTrack("clap", 16),
    newTrack("bass", 16, [0, null, null, null, 0, null, null, null, 3, null, null, null, 4, null, null, null]),
    newTrack("lead", 16),
  ],
});

const text = (value: unknown) => (typeof value === "string" ? value : "");
const clamp = (value: unknown, least: number, most: number, otherwise: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(most, Math.max(least, value)) : otherwise;

/** A step as a sound reads it, whatever the file says. */
export const stepOf = (sound: Sound, value: unknown): Step => {
  if (isDrum(sound)) return typeof value === "number" && value > 0 ? 1 : value === true ? 1 : 0;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < DEGREES ? value : null;
};

/**
 * The beat's format, for {@link JsonDocument}: the title and a track's name
 * are text; tracks are keyed by `id`; a new file is the {@link starter}
 * groove; and `read` takes any JSON without throwing (see the `Read` tests
 * below).
 */
export const BEAT = {
  policy: {
    text: (path: Segment[], kind) =>
      kind === "string" &&
      ((path.length === 1 && path[0] === "title") || (path.length === 3 && path[0] === "tracks" && path[2] === "name")),
  },
  keyedLists: [["tracks"]],
  empty: starter as () => Beat,
  read: (value: Json | undefined): Beat => {
    const object = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
    const length = Math.round(clamp(object.length, 1, 64, 16));
    const scale = (typeof object.scale === "string" && object.scale in SCALES ? object.scale : "minor-pentatonic") as Scale;
    const root = ((ROOTS as readonly string[]).includes(text(object.root)) ? object.root : "A") as Root;
    const seenIds = new Set<string>();
    const tracks: Track[] = [];
    const list = Array.isArray(object.tracks) ? object.tracks : [];
    for (const [at, one] of list.entries()) {
      if (one === null || typeof one !== "object" || Array.isArray(one)) continue;
      const id = text(one.id);
      if (id === "" || seenIds.has(id)) continue;
      seenIds.add(id);
      const sound = ((SOUNDS as string[]).includes(text(one.sound)) ? one.sound : "kick") as Sound;
      const steps = Array.isArray(one.steps) ? one.steps : [];
      tracks.push({
        id,
        name: text(one.name),
        sound,
        volume: clamp(one.volume, 0, 1, 0.8),
        mute: one.mute === true,
        steps: Array.from({ length }, (_, n) => stepOf(sound, steps[n])),
        at,
      });
    }
    return {
      title: text(object.title),
      tempo: Math.round(clamp(object.tempo, 40, 220, 96)),
      length,
      scale,
      root,
      tracks,
    };
  },
} satisfies Format<Beat>;

/** Semitones above the root for a degree, wrapping into the next octave. */
export const semitones = (scale: Scale, degree: number) => {
  const notes = SCALES[scale];
  return notes[degree % notes.length] + 12 * Math.floor(degree / notes.length);
};

/** A degree's note name, as a label: `A`, `C`, ... with a `'` for each octave up. */
export const noteName = (beat: Pick<Beat, "scale" | "root">, degree: number) => {
  const up = semitones(beat.scale, degree);
  return ROOTS[(ROOTS.indexOf(beat.root) + up) % 12] + "'".repeat(Math.floor(up / 12));
};

/** What the same steps become under another sound: hits keep their places. */
export const convertSteps = (steps: Step[], to: Sound): Step[] =>
  isDrum(to) ? steps.map((one) => (one === null || one === 0 ? 0 : 1)) : steps.map((one) => (one ? 0 : null));

/**
 * Set one step, as one token where the file has one -- inserting what the
 * file is missing first, when its list is shorter than the beat's length.
 */
export const setStep = (doc: JsonDocument<Beat>, track: number, step: number, value: Step, by: "person" | "tutor" = "person") => {
  // `track` is the place in the file's list (`Track.at`).
  const list = doc.node(["tracks", track, "steps"]);
  if (list?.kind !== "array") {
    // No list there to change one element of: the whole of it, as it reads, with this step.
    const steps = [...(doc.value.tracks.find((one) => one.at === track)?.steps ?? [])];
    steps[step] = value;
    return doc.edit([{ op: "set", path: ["tracks", track, "steps"], value: steps }], by);
  }
  const sound = doc.value.tracks.find((one) => one.at === track)?.sound ?? "kick";
  const edits = [];
  for (let n = list.children.length; n < step; n++)
    edits.push({ op: "insert" as const, path: ["tracks", track, "steps"], index: n, value: rest(sound) });
  edits.push(
    step < list.children.length
      ? { op: "set" as const, path: ["tracks", track, "steps", step], value }
      : { op: "insert" as const, path: ["tracks", track, "steps"], index: step, value },
  );
  return doc.edit(edits, by);
};

/**
 * A beat as a model reads a grid: a header, then one line per track, a
 * column per step, a bar between each group of four. `x` is a hit, a digit
 * a scale degree, `.` silence.
 */
export const describe = (beat: Beat) => {
  const notes = Array.from({ length: DEGREES }, (_, degree) => `${degree}=${noteName(beat, degree)}`).join(" ");
  const lines = [
    `Beat: ${beat.title || "(untitled)"}`,
    `tempo ${beat.tempo} bpm, ${beat.length} steps (sixteenth notes), scale ${beat.scale} on ${beat.root}`,
    `melodic degrees: ${notes}`,
    `${beat.tracks.length} tracks; steps are in the file as tracks[i].steps[n] (drums 1/0, melodic a degree 0-7 or null):`,
  ];
  const width = Math.max(0, ...beat.tracks.map((track) => `[${track.at}] ${track.name} (${track.sound})`.length));
  beat.tracks.forEach((track) => {
    const cells = track.steps.map((step) => (isDrum(track.sound) ? (step ? "x" : ".") : step === null ? "." : String(step)));
    const grid = cells
      .map((cell, n) => (n > 0 && n % 4 === 0 ? `| ${cell}` : cell))
      .join(" ");
    const label = `[${track.at}] ${track.name} (${track.sound})`.padEnd(width);
    lines.push(`${label}  ${grid}   id ${track.id}${track.mute ? ", muted" : ""}, volume ${track.volume}`);
  });
  return lines.join("\n");
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure, Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { beginEmpty, describeStarter, everyPair, fewLost, holdsUp, pastTheEnd, together } from "./format.harness";

declare namespace BeatFile {
  /** an empty file begins as the starter beat, readable, each track's steps on one line */
  export type Start = Expect<
    Invoke<typeof beginEmpty, []>,
    "=",
    { hasBegun: true; valid: true; tracks: "kick,snare,hat,clap,bass,lead"; oneLineSteps: true }
  >;

  /** what the tutor reads: the beat as a grid, with every track's place, id and the notes the degrees are */
  export type Description = Expect<
    Invoke<typeof describeStarter, []>,
    "=",
    "Beat: Groove\ntempo 100 bpm, 8 steps (sixteenth notes), scale minor-pentatonic on A\nmelodic degrees: 0=A 1=C 2=D 3=E 4=G 5=A' 6=C' 7=D'\n3 tracks; steps are in the file as tracks[i].steps[n] (drums 1/0, melodic a degree 0-7 or null):\n[0] Kick (kick)    x . . . | x . . .   id k, volume 0.9\n[1] Snare (snare)  . . x . | . . x .   id s, volume 0.8\n[2] Bass (bass)    0 . . . | 3 . . .   id b, volume 0.7"
  >;

  /** a step past the end of a short list: the list is filled in up to it */
  export type PastTheEnd = Expect<
    Invoke<typeof pastTheEnd, []>,
    "=",
    { ok: true; kick: [1, 0, 0, 0, 0, 1]; readBack: "10000100" }
  >;

  /** two people at once, heard, and settled: the same beat for both, valid, and this one */
  export type Together = Table<
    typeof together,
    [
      /** toggling different steps of one track: both kept */
      [
        args: [{ toggle: "k"; step: 1 }, { toggle: "k"; step: 3 }],
        expected: { same: true; valid: true; tempo: 100; order: "k,s,b"; k: "Kick: 11011000"; s: "Snare: 00100010"; b: "Bass: 0...3..." },
      ],
      /** the same step set to two notes: one of them, never a mixture */
      [
        args: [{ note: "b"; step: 1; degree: 2 }, { note: "b"; step: 1; degree: 5 }],
        expected: { same: true; valid: true; tempo: 100; order: "k,s,b"; k: "Kick: 10001000"; s: "Snare: 00100010"; b: "Bass: 05..3..." },
      ],
      /** removing beats changing: a step toggled in a track somebody deletes goes with it */
      [
        args: [{ remove: "k" }, { toggle: "k"; step: 3 }],
        expected: { same: true; valid: true; tempo: 100; order: "s,b"; s: "Snare: 00100010"; b: "Bass: 0...3..." },
      ],
      /** both moving one track up: it moves once */
      [
        args: [{ move: "b"; by: -1 }, { move: "b"; by: -1 }],
        expected: { same: true; valid: true; tempo: 100; order: "k,b,s"; k: "Kick: 10001000"; b: "Bass: 0...3..."; s: "Snare: 00100010" },
      ],
      /** both typing in one track's name: both typings kept */
      [
        args: [{ name: "k"; type: "Big "; at: 0 }, { name: "k"; type: " drum"; at: 4 }],
        expected: { same: true; valid: true; tempo: 100; order: "k,s,b"; k: "Big Kick drum: 10001000"; s: "Snare: 00100010"; b: "Bass: 0...3..." },
      ],
      /** both setting the tempo: one number, one of theirs */
      [
        args: [{ tempo: 120 }, { tempo: 96 }],
        expected: { same: true; valid: true; tempo: 96; order: "k,s,b"; k: "Kick: 10001000"; s: "Snare: 00100010"; b: "Bass: 0...3..." },
      ],
      /** both typing over the tempo in the text, a key at a time: still one of theirs, never 12096 */
      [
        args: [{ over: "tempo"; typedText: "120" }, { over: "tempo"; typedText: "96" }],
        expected: { same: true; valid: true; tempo: 96; order: "k,s,b"; k: "Kick: 10001000"; s: "Snare: 00100010"; b: "Bass: 0...3..." },
      ],
      /** the tutor setting a step by a written path while a person types the track's name: both */
      [
        args: [{ tutor: "tracks[0].steps[2]"; value: 1 }, { name: "k"; type: "!"; at: 4 }],
        expected: { same: true; valid: true; tempo: 100; order: "k,s,b"; k: "Kick!: 10101000"; s: "Snare: 00100010"; b: "Bass: 0...3..." },
      ],
    ]
  >;

  /** every pair of 16 things two people can do to a beat at once ends as one valid beat */
  export type EveryPair = Expect<Invoke<typeof everyPair, []>, "=", { tried: 256; bad: [] }>;

  /**
   * two and three people doing anything for 30 rounds: nobody diverges, and
   * the file almost always stays valid. (What is left is a comma after the
   * last track when one person moves a track to the top and another deletes
   * the one it passed -- `edgeSeparatorsIn`'s case, which it misses when the
   * mover also wrote the text after it.)
   */
  /** Heavy on purpose: many sessions, many rounds. */
  export type Soak = Configure<{ timeout: 90_000 }, Table<
    typeof holdsUp,
    [
      [args: [seeds: 30, rounds: 30, hear: 0.95, most: 3, crowd: 2], expected: { diverged: 0; fewInvalid: true }],
      [args: [seeds: 30, rounds: 30, hear: 0.5, most: 1, crowd: 3], expected: { diverged: 0; fewInvalid: true }],
      /** five people, two of whom retype a tempo neither saw the other change: still one number (seeds 14 and 25 were 13786 and 9693) */
      [args: [seeds: 30, rounds: 40, hear: 0.5, most: 0, crowd: 5], expected: { diverged: 0; fewInvalid: true }],
    ]
  >>;

  /**
   * LOSS: of everything typed by a group, nothing is gone that nobody chose
   * to remove -- every letter is erased by someone who saw it, gone with
   * a track somebody removed or moved at that moment, or still there
   * (`json/ledger.harness.ts`)
   */
  export type Loss = Configure<{ timeout: 60_000 }, Table<
    typeof fewLost,
    [
      [args: [seeds: 30, rounds: 30, hear: 0.9, crowd: 3, most: 0], expected: { lost: true }],
      [args: [seeds: 30, rounds: 40, hear: 0.5, crowd: 5, most: 0], expected: { lost: true }],
    ]
  >>;
}

declare namespace BEAT {
  /** reading a file: what is missing is filled in, junk is skipped, and every number is brought into range */
  export type Read = Table<
    typeof BEAT.read,
    [
      /** nothing at all reads as an empty beat with the defaults */
      [args: [value: undefined], expected: { title: ""; tempo: 96; length: 16; scale: "minor-pentatonic"; root: "A"; tracks: [] }],
      /** tempo 40 to 220 and a whole length; an unknown scale or root is the default one */
      [
        args: [value: { title: "Fast"; tempo: 500; length: 3.6; scale: "dorian"; root: "H"; tracks: [] }],
        expected: { title: "Fast"; tempo: 220; length: 4; scale: "minor-pentatonic"; root: "A"; tracks: [] },
      ],
      /** steps as each sound reads them, exactly `length` of them: a drum hits or not, a melody plays a degree 0 to 7 or rests */
      [
        args: [
          value: {
            length: 4;
            tracks: [
              { id: "d"; name: "Kick"; sound: "kick"; steps: [2, true, -1] },
              { id: "m"; sound: "bass"; volume: 3; mute: true; steps: [0, 7, 8, 2.5, 1] },
            ];
          },
        ],
        expected: {
          title: "";
          tempo: 96;
          length: 4;
          scale: "minor-pentatonic";
          root: "A";
          tracks: [
            { id: "d"; name: "Kick"; sound: "kick"; volume: 0.8; mute: false; steps: [1, 1, 0, 0]; at: 0 },
            { id: "m"; name: ""; sound: "bass"; volume: 1; mute: true; steps: [0, 7, null, null]; at: 1 },
          ];
        },
      ],
      /** junk is skipped, the first copy of an id is the one read, and `at` is the place in the file's list */
      [
        args: [value: { length: 2; tracks: [null, { id: "a"; sound: "hat" }, { id: "a"; sound: "snare" }, { sound: "clap" }] }],
        expected: {
          title: "";
          tempo: 96;
          length: 2;
          scale: "minor-pentatonic";
          root: "A";
          tracks: [{ id: "a"; name: ""; sound: "hat"; volume: 0.8; mute: false; steps: [0, 0]; at: 1 }];
        },
      ],
    ]
  >;
}
