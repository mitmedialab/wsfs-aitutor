/**
 * What `ProposedChange.svelte`'s test snippets are handed, as `h`.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import { flushSync, tick } from "svelte";
import type { ApplyResult, CodeHands } from "./code.svelte";
import type { Choice, Part } from "./conversation.svelte";

type ToolPart = Extract<Part, { type: "tool" }>;

/** A one-line fix, offered. */
export const EDIT: ToolPart = {
  type: "tool",
  id: "c1",
  name: "propose_edit",
  input: {
    path: "main.py",
    find: "    return sum(xs) / len(xs)",
    replace: "    return sum(xs) / max(len(xs), 1)",
    why: "An empty list no longer divides by zero.",
  },
  result: { ok: true, text: "Offered.", images: [], data: { status: "proposed", path: "main.py", line: 2 } },
};

/** The same fix, refused by the browser when it was proposed. */
export const REFUSED_EDIT: ToolPart = {
  ...EDIT,
  id: "c2",
  result: { ok: false, text: "The student cannot change main.py: this workspace is read-only.", images: [] },
};

/** The same fix, made when the tutor asked: the student lets it change their files without asking. */
export const EDIT_MADE_AT_ONCE: ToolPart = {
  ...EDIT,
  id: "c4",
  result: { ok: true, text: "Changed main.py at line 2.", images: [], data: { status: "applied", path: "main.py", line: 2 } },
};

/** A new file, offered. */
export const CREATE: ToolPart = {
  type: "tool",
  id: "c3",
  name: "create_file",
  input: { path: "tests/test_main.py", content: "import main\n\nassert main.average([2]) == 2\n", why: "A first test." },
  result: { ok: true, text: "Offered.", images: [], data: { status: "proposed", path: "tests/test_main.py" } },
};

/** The fix, applied on an earlier visit: the transcript read back says so. */
export const APPLIED_EDIT: ToolPart = { ...EDIT, id: "c5", choice: "applied" };

/** The fix, dismissed on an earlier visit. */
export const DISMISSED_EDIT: ToolPart = { ...EDIT, id: "c6", choice: "dismissed" };

/** The new file, made on an earlier visit. */
export const CREATED_FILE: ToolPart = { ...CREATE, id: "c7", choice: "applied" };

/**
 * Hands that keep every apply and create, answering each with `answer`, and
 * `recordChoice`, which keeps what the card said the student did.
 */
export const makeRecorder = (answer: ApplyResult = { ok: true }) => {
  const calls: unknown[][] = [];
  const choices: Choice[] = [];
  const hands: CodeHands = {
    files: () => ["main.py"],
    refusal: () => undefined,
    text: async () => "",
    show: async () => true,
    apply: async (...args) => (calls.push(["apply", ...args]), answer),
    create: async (...args) => (calls.push(["create", ...args]), answer),
  };
  return { hands, calls, recordChoice: (choice: Choice) => void choices.push(choice), choices };
};

/** Whether the card offers its buttons. */
export const offers = (card: HTMLElement) =>
  card.querySelector('[data-region="proposal-apply"]') !== null ||
  card.querySelector('[data-region="proposal-dismiss"]') !== null;

/** Click the button with this `data-region`. */
export const press = (card: HTMLElement, region: string) => {
  const button = card.querySelector<HTMLButtonElement>(`[data-region="${region}"]`);
  if (!button) throw new Error(`no ${region} button`);
  button.click();
};

/** After a click's promise has settled and the card has drawn it. */
export const settle = async () => {
  await tick();
  await Promise.resolve();
  flushSync();
};

export const stateOf = (card: HTMLElement) =>
  card.querySelector<HTMLElement>('[data-region="tool-proposal"]')?.dataset.state;

export const statusOf = (card: HTMLElement) =>
  card.querySelector('[data-region="proposal-status"]')?.textContent?.trim();

/** The diff as drawn, a line each. */
export const diffOf = (card: HTMLElement) =>
  [...card.querySelectorAll<HTMLElement>('[data-region="proposal-diff"] [data-kind]')].map((line) => line.textContent);
