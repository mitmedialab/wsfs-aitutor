/**
 * What `code.svelte.ts`'s tests call: the tutor's code tools carried out as
 * the chat carries them out, against a workspace's hands that record what
 * they were asked to do. Imported as a type only.
 */
import { onTestFinished } from "vitest";
import { carryOutOnCode, code, lineDiff, placeOf, type CodeHands } from "./code.svelte";

/**
 * Called as `carryOut` in `tools.ts` calls it -- with whatever hands are
 * registered. `tools.ts` itself cannot be loaded here: it imports the
 * whiteboard, whose component's styles are for a page.
 */
const carryOut = (name: string, input: Record<string, unknown>) => carryOutOnCode(code.current, name, input);

const FILES: Record<string, string> = {
  "main.py": "def average(xs):\n    return sum(xs) / len(xs)\n\nprint(average([]))\n",
  "src/util.py": "X = 1\n",
  "windows.py": "a = 1\r\nb = 2\r\n",
  "given.py": "def given():\n    pass\n",
};

/** Hands over `FILES`, `given.py` read-only (or everything, when `readonly`), keeping every apply and create. */
const hands = (readonly = false) => {
  const calls: unknown[][] = [];
  const fakeHands: CodeHands = {
    files: () => Object.keys(FILES),
    refusal: (path) =>
      readonly ? "this workspace is read-only" : path === "given.py" ? "this file is read-only here" : undefined,
    text: async (path) => FILES[path],
    show: async () => true,
    apply: async (...args) => (calls.push(args), { ok: true }),
    create: async (...args) => (calls.push(args), { ok: true }),
  };
  onTestFinished(code.register(fakeHands));
  return { changes: calls };
};

/** A tool call carried out: whether it was done, its first sentence, its data, and anything applied. */
export const carryOutTool = async (name: string, input: Record<string, unknown>, readonly = false) => {
  const { changes: calls } = hands(readonly);
  const answer = await carryOut(name, input);
  return {
    ok: answer.ok,
    sentence: answer.text.split(/\.\s/)[0].replace(/\.$/, ""),
    data: answer.data ?? null,
    changes: calls,
  };
};

/** A tool call carried out for a student who lets the tutor change their files without asking. */
export const carryOutWithConsent = async (name: string, input: Record<string, unknown>) => {
  const { changes: calls } = hands();
  const answer = await carryOutOnCode(code.current, name, input, true);
  return {
    ok: answer.ok,
    sentence: answer.text.split(/:\s/)[0],
    data: answer.data ?? null,
    changes: calls,
  };
};

/** A tool call with no workspace's hands registered. */
export const carryOutWithNothingOpen = () => carryOut("propose_edit", { path: "main.py", find: "a", replace: "b" });

/** Where the text is, or the gist of why not: `not there`, `no text`, or `<n> times`. */
export const findPlace = (text: string, find: string) => {
  const at = placeOf(text, find);
  if (typeof at === "number") return at;
  if (at.includes("is not in the file")) return "not there";
  if (at.includes("no text")) return "no text";
  return at.match(/\d+ times/)?.[0] ?? at;
};

/** A diff, one string per line: its mark, then its text. */
export const diffLines = (before: string, after: string) => lineDiff(before, after).map((line) => `${line.kind}${line.text}`);

/** Hands registered, used, and taken away. */
export const registerUseAndRelease = async () => {
  const calls: unknown[][] = [];
  const release = code.register({
    files: () => [],
    refusal: () => undefined,
    text: async () => undefined,
    show: async () => false,
    apply: async (...args) => (calls.push(args), { ok: true }),
    create: async () => ({ ok: true }),
  });
  await code.current?.apply("main.py", "a", "b");
  release();
  return { changes: calls, after: code.current ?? null };
};
