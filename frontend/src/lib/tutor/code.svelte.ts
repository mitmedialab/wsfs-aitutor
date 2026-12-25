/**
 * The tutor's hands on the student's code, in the browser: pointing at lines,
 * and offering changes that the student applies with a click.
 *
 * The tools are the workspace kit's (`backend/llms/tutor/workspace.py`); the reads among them
 * (list, read, search, run output) are carried out on the server. These three
 * need the student's screen:
 *
 *   show_lines    opens the file and highlights the lines.
 *   propose_edit  offers one change: the exact text to replace, and what to
 *                 put there. Checked here against the file as the student has
 *                 it (it must be there exactly once, and the student must be
 *                 able to change the file), then shown as a card in the chat.
 *   create_file   offers a new file, the same way.
 *
 * THE STUDENT IS IN CHARGE. A proposal answers the tutor at once ("proposed")
 * and changes nothing. Only the card's Apply (or Create) changes a file, and
 * an applied edit is one step in the editor's own undo history, so one
 * Ctrl-Z takes it back. No tool here edits without that click -- unless the
 * student has said the tutor may change their files without asking
 * (`consent.svelte.ts`), when the same change is made at once, as one step
 * to undo, and the tutor is told it was.
 *
 * Free of any editor at runtime, so the chat can import it cheaply: the
 * workspace registers what it can do as {@link CodeHands} on {@link code}.
 */
import type { ToolAnswer } from "./tools";

/** What came of applying a change: done, or why not, in words the student reads. */
export type ApplyResult = { ok: true } | { ok: false; why: string };

/**
 * What the open workspace lets the tutor's tools do, registered with
 * {@link code} by the workspace for as long as it is open.
 */
export type CodeHands = {
  /** Every file's path, folders left out. */
  files: () => string[];
  /** Why the student cannot change `path` (or make a file there), or `undefined` when they can. */
  refusal: (path: string) => string | undefined;
  /** The file's text as the student has it now, unsaved typing included; `undefined` for no text file. */
  text: (path: string) => Promise<string | undefined>;
  /** Open the file and highlight lines `from` to `to`. False when it could not be opened. */
  show: (path: string, from: number, to: number) => Promise<boolean>;
  /**
   * Replace the one place `find` is in the file with `replace`, as one step
   * Ctrl-Z takes back, checking again first (with {@link placeOf}) against
   * the file as it is at that moment.
   */
  apply: (path: string, find: string, replace: string) => Promise<ApplyResult>;
  /** Make a new file holding `content`, with any folders it needs, and open it. */
  create: (path: string, content: string) => Promise<ApplyResult>;
};

/** The open workspace's {@link CodeHands}. Use the one instance, {@link code}. */
class Hands {
  current = $state.raw<CodeHands | undefined>(undefined);

  /** Register a workspace's hands; the function returned takes them away again. */
  register(hands: CodeHands) {
    this.current = hands;
    return () => {
      if (this.current === hands) this.current = undefined;
    };
  }
}

/** What the tutor's code tools can do in this tab. See {@link CodeHands}. */
export const code = new Hands();

/** The names of the tools carried out here. */
export const CODE_TOOLS = new Set(["show_lines", "propose_edit", "create_file"]);

/** The origin of a tutor's change written straight into a file's shared text. */
export const TUTOR_ORIGIN = { tutor: "applied" };

/** Line endings as the editor keeps them. */
const lf = (text: string) => text.replace(/\r\n?/g, "\n");

/**
 * Where `find` is in `text` -- its offset -- or why it cannot be said: it is
 * not there, or it is there more than once (overlaps counted, so "aa" in
 * "aaa" is two places). Asked when the tutor proposes and again when the
 * student applies, since they may have typed in between.
 */
export function placeOf(text: string, find: string): number | string {
  if (find === "") return "There is no text to find: give the exact lines to replace.";
  const first = text.indexOf(find);
  if (first === -1)
    return "The text to find is not in the file exactly as given. It must match character for character, indentation included and without line numbers.";
  let count = 1;
  for (let at = text.indexOf(find, first + 1); at !== -1; at = text.indexOf(find, at + 1)) count += 1;
  if (count > 1)
    return `The text to find is in the file ${count} times. Include a neighboring line so that it is there once.`;
  return first;
}

/**
 * The file a tutor's path names, or why there is none. As forgiving as the
 * server's reads: `./main.py` is `main.py`, and the end of a path names the
 * one file it ends.
 */
export function resolvePath(files: string[], tutorPath: unknown): { path: string } | { why: string } {
  const target = String(tutorPath ?? "")
    .normalize("NFC")
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "");
  if (target === "") return { why: "Give a file's path." };
  if (files.includes(target)) return { path: target };
  const endMatches = files.filter((one) => one.endsWith(`/${target}`));
  if (endMatches.length === 1) return { path: endMatches[0] };
  if (endMatches.length > 1) return { why: `More than one file is called that: ${endMatches.sort().join(", ")}. Give the whole path.` };
  return { why: `There is no file ${target} in the workspace.` };
}

/** A path a new file can have: no empty, `.` or `..` parts. */
const usable = (path: string) =>
  path !== "" && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

const failure = (text: string): ToolAnswer => ({ ok: false, text, images: [] });

const whole = (value: unknown, otherwise: number) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : otherwise;
};

const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length;

/**
 * Carry out `show_lines`, `propose_edit` or `create_file` against `hands`.
 * Never rejects: a call that cannot be done answers `ok: false` with why, in
 * words the model reads -- a refusal it can act on, such as reading the file
 * again before proposing.
 */
export async function carryOutOnCode(
  hands: CodeHands | undefined,
  name: string,
  input: Record<string, any>,
  /** The student lets the tutor change their files without a card to apply (`consent`). */
  changesWithoutAsking = false,
): Promise<ToolAnswer> {
  if (!hands) return failure("The student's workspace is not open in their browser right now.");

  if (name === "create_file") {
    const path = String(input.path ?? "")
      .trim()
      .replace(/^(\.\/)+/, "")
      .replace(/^\/+/, "");
    if (!usable(path)) return failure(`${JSON.stringify(input.path ?? "")} cannot be a file's path.`);
    if (hands.files().includes(path))
      return failure(`${path} already exists. Offer a change to it with propose_edit instead.`);
    const refusal = hands.refusal(path);
    if (refusal) return failure(`The student cannot make files here: ${refusal}. Describe the file in words instead.`);
    if (changesWithoutAsking) {
      const outcome = await hands.create(path, String(input.content ?? ""));
      if (!outcome.ok) return failure(`${path} could not be made: ${outcome.why}`);
      return {
        ok: true,
        text: `Made ${path}: the student lets you change their files without asking. They can delete it.`,
        images: [],
        data: { status: "applied", path },
      };
    }
    return {
      ok: true,
      text: `Offered to the student as a card with Create and Dismiss. Nothing has been made yet, and you will not be told whether they make it.`,
      images: [],
      data: { status: "proposed", path },
    };
  }

  const match = resolvePath(hands.files(), input.path);
  if ("why" in match) return failure(match.why);
  const { path } = match;
  const stored = await hands.text(path);
  if (stored === undefined) return failure(`${path} is not a text file.`);
  const text = lf(stored);

  if (name === "show_lines") {
    const total = text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
    const start = Math.max(1, whole(input.start_line, 1));
    const end = Math.min(total, Math.max(start, whole(input.end_line, start)));
    if (start > total) return failure(`${path} has only ${total} line${total === 1 ? "" : "s"}.`);
    if (!(await hands.show(path, start, end))) return failure(`${path} could not be opened on the student's screen.`);
    return {
      ok: true,
      text: `Showing ${path}, lines ${start}-${end}, highlighted on the student's screen.`,
      images: [],
      data: { path, start, end },
    };
  }

  if (name === "propose_edit") {
    const refusal = hands.refusal(path);
    if (refusal)
      return failure(`The student cannot change ${path}: ${refusal}. Describe the change in words instead.`);
    const find = lf(String(input.find ?? ""));
    const replace = lf(String(input.replace ?? ""));
    if (find === replace) return failure("That change would leave the file as it is.");
    const at = placeOf(text, find);
    if (typeof at === "string") return failure(`${at} Read ${path} again and copy the lines from it.`);
    if (changesWithoutAsking) {
      const outcome = await hands.apply(path, find, replace);
      if (!outcome.ok) return failure(`${path} could not be changed: ${outcome.why}`);
      return {
        ok: true,
        text: `Changed ${path} at line ${lineAt(text, at)}: the student lets you change their files without asking. One Ctrl-Z takes it back.`,
        images: [],
        data: { status: "applied", path, line: lineAt(text, at) },
      };
    }
    return {
      ok: true,
      text: `Offered to the student as a card with Apply and Dismiss (at line ${lineAt(text, at)} of ${path}). Nothing has changed yet, and you will not be told whether they apply it.`,
      images: [],
      data: { status: "proposed", path, line: lineAt(text, at) },
    };
  }

  return failure(`Unknown tool: ${name}`);
}

/** One line of a {@link lineDiff}: kept, taken out, or put in. */
export type DiffLine = { kind: " " | "-" | "+"; text: string };

/** Lines a diff is worked out over at most; past it, all old lines then all new. */
const MOST_DIFF_LINES = 400;

/**
 * `before` turned into `after`, line by line: what a proposal card draws.
 * The lines the two share stay in place (a longest common subsequence), so a
 * one-line fix in a ten-line excerpt reads as one line out and one in.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = lf(before).split("\n");
  const b = lf(after).split("\n");
  if (a.length > MOST_DIFF_LINES || b.length > MOST_DIFF_LINES)
    return [...a.map((text) => ({ kind: "-" as const, text })), ...b.map((text) => ({ kind: "+" as const, text }))];
  const longest = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      longest[i][j] = a[i] === b[j] ? longest[i + 1][j + 1] + 1 : Math.max(longest[i + 1][j], longest[i][j + 1]);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: " ", text: a[i] });
      i += 1;
      j += 1;
    } else if (longest[i + 1][j] >= longest[i][j + 1]) lines.push({ kind: "-", text: a[i++] });
    else lines.push({ kind: "+", text: b[j++] });
  }
  for (; i < a.length; i++) lines.push({ kind: "-", text: a[i] });
  for (; j < b.length; j++) lines.push({ kind: "+", text: b[j] });
  return lines;
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { registerUseAndRelease, carryOutTool, carryOutWithConsent, carryOutWithNothingOpen, diffLines, findPlace } from "./code.harness";

declare namespace placeOf {
  /** the offset of the one place the text is; why not when it is nowhere, or more than once */
  export type Place = Table<
    typeof findPlace,
    [
      [args: [text: "a = 1\nb = 2\n", find: "b = 2"], expected: 6],
      [args: [text: "a = 1\nb = 2\n", find: "c = 3"], expected: "not there"],
      [args: [text: "x\nx\n", find: "x"], expected: "2 times"],
      /** overlapping places count: a find that could land two ways is refused */
      [args: [text: "aaa", find: "aa"], expected: "2 times"],
      [args: [text: "a", find: ""], expected: "no text"],
    ]
  >;
}

declare namespace carryOutOnCode {
  /** with the student's consent the change is made at once, and the tutor is told it was */
  export type WithConsent = Table<
    typeof carryOutWithConsent,
    [
      [
        args: ["propose_edit", { path: "main.py"; find: "len(xs)"; replace: "max(len(xs), 1)"; why: "" }],
        expected: { ok: true; sentence: "Changed main.py at line 2"; data: { status: "applied"; path: "main.py"; line: 2 }; changes: [["main.py", "len(xs)", "max(len(xs), 1)"]] },
      ],
      [
        args: ["create_file", { path: "notes.txt"; content: "hi\n"; why: "" }],
        expected: { ok: true; sentence: "Made notes.txt"; data: { status: "applied"; path: "notes.txt" }; changes: [["notes.txt", "hi\n"]] },
      ],
      /** and what may not be changed is refused all the same */
      [
        args: ["propose_edit", { path: "given.py"; find: "pass"; replace: "return 1"; why: "" }],
        expected: { ok: false; sentence: "The student cannot change given.py"; data: null; changes: [] },
      ],
    ]
  >;

  /** a proposal is checked against the file as the student has it, and answers at once; nothing is applied */
  export type Proposals = Table<
    typeof carryOutTool,
    [
      [
        args: ["propose_edit", { path: "main.py"; find: "len(xs)"; replace: "max(len(xs), 1)"; why: "no zero" }],
        expected: { ok: true; sentence: "Offered to the student as a card with Apply and Dismiss (at line 2 of main.py)"; data: { status: "proposed"; path: "main.py"; line: 2 }; changes: [] },
      ],
      /** the end of a path names the one file it ends */
      [
        args: ["propose_edit", { path: "./util.py"; find: "X = 1"; replace: "X = 2"; why: "" }],
        expected: { ok: true; sentence: "Offered to the student as a card with Apply and Dismiss (at line 1 of src/util.py)"; data: { status: "proposed"; path: "src/util.py"; line: 1 }; changes: [] },
      ],
      /** lines are found in a file stored with Windows line endings, which the tutor reads without them */
      [
        args: ["propose_edit", { path: "windows.py"; find: "a = 1\nb = 2"; replace: "a = 2"; why: "" }],
        expected: { ok: true; sentence: "Offered to the student as a card with Apply and Dismiss (at line 1 of windows.py)"; data: { status: "proposed"; path: "windows.py"; line: 1 }; changes: [] },
      ],
      /** text that is not in the file exactly once is refused, and the tutor is told to read it again */
      [
        args: ["propose_edit", { path: "main.py"; find: "len( xs )"; replace: "1"; why: "" }],
        expected: { ok: false; sentence: "The text to find is not in the file exactly as given"; data: null; changes: [] },
      ],
      [
        args: ["propose_edit", { path: "main.py"; find: "xs"; replace: "values"; why: "" }],
        expected: { ok: false; sentence: "The text to find is in the file 3 times"; data: null; changes: [] },
      ],
      /** a file the student may not change is refused with why */
      [
        args: ["propose_edit", { path: "given.py"; find: "pass"; replace: "return 1"; why: "" }],
        expected: { ok: false; sentence: "The student cannot change given.py: this file is read-only here"; data: null; changes: [] },
      ],
      [
        args: ["propose_edit", { path: "nowhere.py"; find: "a"; replace: "b"; why: "" }],
        expected: { ok: false; sentence: "There is no file nowhere.py in the workspace"; data: null; changes: [] },
      ],
      [
        args: ["propose_edit", { path: "main.py"; find: "xs"; replace: "xs"; why: "" }],
        expected: { ok: false; sentence: "That change would leave the file as it is"; data: null; changes: [] },
      ],
      /** a new file is offered the same way; one that exists, or a path that cannot be one, is refused */
      [
        args: ["create_file", { path: "tests/test_main.py"; content: "import main\n"; why: "a test" }],
        expected: { ok: true; sentence: "Offered to the student as a card with Create and Dismiss"; data: { status: "proposed"; path: "tests/test_main.py" }; changes: [] },
      ],
      [
        args: ["create_file", { path: "main.py"; content: ""; why: "" }],
        expected: { ok: false; sentence: "main.py already exists"; data: null; changes: [] },
      ],
      [
        args: ["create_file", { path: "../escape.py"; content: ""; why: "" }],
        expected: { ok: false; sentence: '"../escape.py" cannot be a file\'s path'; data: null; changes: [] },
      ],
      /** pointing at lines opens the file and highlights them, clamped to the file */
      [
        args: ["show_lines", { path: "main.py"; start_line: 2; end_line: 99 }],
        expected: { ok: true; sentence: "Showing main.py, lines 2-4, highlighted on the student's screen"; data: { path: "main.py"; start: 2; end: 4 }; changes: [] },
      ],
      [
        args: ["show_lines", { path: "main.py"; start_line: 9; end_line: 10 }],
        expected: { ok: false; sentence: "main.py has only 4 lines"; data: null; changes: [] },
      ],
    ]
  >;

  /** in a read-only workspace nothing can be offered */
  export type ReadOnly = Table<
    typeof carryOutTool,
    [
      [
        args: ["propose_edit", { path: "main.py"; find: "len(xs)"; replace: "1"; why: "" }, readonly: true],
        expected: { ok: false; sentence: "The student cannot change main.py: this workspace is read-only"; data: null; changes: [] },
      ],
      [
        args: ["create_file", { path: "new.py"; content: ""; why: "" }, readonly: true],
        expected: { ok: false; sentence: "The student cannot make files here: this workspace is read-only"; data: null; changes: [] },
      ],
    ]
  >;

  /** with no workspace open there is nothing to act on, and the tutor is told so */
  export type NothingOpen = Expect<
    Invoke<typeof carryOutWithNothingOpen, []>,
    "=",
    { ok: false; text: "The student's workspace is not open in their browser right now."; images: [] }
  >;
}

declare namespace lineDiff {
  /** shared lines stay; what changed reads as a line out and a line in */
  export type Lines = Table<
    typeof diffLines,
    [
      [args: [before: "a\nb\nc", after: "a\nB\nc"], expected: [" a", "-b", "+B", " c"]],
      [args: [before: "a", after: "a\nb"], expected: [" a", "+b"]],
      [args: [before: "a\r\nb", after: "b"], expected: ["-a", " b"]],
    ]
  >;
}

declare namespace Hands {
  /** a workspace's apply goes through what it registered, and taking its hands away leaves none */
  export type Registration = Expect<Invoke<typeof registerUseAndRelease, []>, "=", { changes: [["main.py", "a", "b"]]; after: null }>;
}
