/**
 * What `Assistant.svelte`'s test snippets are handed, as `h`: a conversation
 * over a stand-in workspace whose tutor answers from a script, and the
 * panel's own controls to press. Imported by the component as a type only,
 * so it never reaches a build.
 */
import { Refusal, type AnswerEvent, type QueryReceipt, type Turn as TurnRecord, type Workspace } from "../wsfs/";
import { Conversation } from "./conversation.svelte";
import { sleep } from "$lib/harness";

export { sleep };

/** One line of an answer's stream. */
const line = (type: AnswerEvent["type"], more: Partial<AnswerEvent> = {}): AnswerEvent => ({
  type,
  delta: "",
  text: "",
  ...more,
});

/** An answer that says `text` and is over. */
async function* say(text: string) {
  yield line("delta", { delta: text });
  yield line("end", { text });
}

/** A conversation attached to a workspace whose tutor is `tutor`, in which `turns` were said before. */
const attach = (tutor: Partial<Workspace["tutor"]>, turns: Partial<TurnRecord>[] = []) => {
  const conversation = new Conversation();
  const workspace = {
    tutor: { transcript: async () => ({ turns, more: false }), ...tutor },
    watch: () => () => undefined,
  } as unknown as Workspace;
  conversation.attach(workspace, (entry) => entry);
  return conversation;
};

/** A conversation whose first question is past a limit, and whose others are answered. */
export const makeLimited = () => {
  let asked = 0;
  return attach({
    ask: async (): Promise<QueryReceipt> => {
      asked += 1;
      if (asked === 1) throw new Refusal("POST /chat: 429", { sentence: "Ask again in 10 minutes." });
      return { message_id: `M-${asked}`, token: "K" };
    },
    hear: () => say("Because."),
  });
};

/**
 * One answer, half said, that goes no further until it is stopped, and two
 * tabs: `asker`, whose question it is to be, and `other`, opened meanwhile.
 * Both hear it from its beginning. `stops` is every stop the server was told
 * of, `toolAnswers` how many of the browser's tools were carried out.
 */
export const makeStoppable = () => {
  let end!: () => void;
  const isStopped = new Promise<void>((resolve) => (end = resolve));
  const stops: string[] = [];
  const toolAnswers: string[] = [];
  async function* hear() {
    yield line("delta", { delta: "Half " });
    yield line("tool", { tool: { id: "c1", name: "no_such_tool", input: {}, client: true } });
    await isStopped;
    yield line("tool_result", { tool: { id: "c1", ok: false, text: "Not done: the answer was stopped.", images: [] } });
    yield line("end", { text: "Half ", cut_short: "stopped" });
  }
  const tutor: Partial<Workspace["tutor"]> = {
    ask: async () => ({ message_id: "M-1", token: "K" }),
    hear,
    stop: async (message) => {
      stops.push(message);
      end();
    },
    submitToolAnswer: async (_token, call) => void toolAnswers.push(call),
  };
  const at = { minted_at: null, offset: null, accepted_at: "2026-12-18T10:00:00Z" };
  return {
    asker: attach(tutor),
    openAnother: () => attach(tutor, [{ message_id: "M-1", at, text: "why?", token: "K" }]),
    stops,
    toolAnswers,
  };
};

/**
 * An answer whose connection drops halfway through a tool the browser is
 * carrying out, twice: the first time only the connection (the answer goes
 * on, and is heard again from its beginning), the second time the server
 * (which has written down how far it got). `submitted` is the tool's every
 * answer told to the server, `questions` every question the panel sent.
 */
export const makeDropping = () => {
  const submitted: string[] = [];
  const at = { minted_at: null, offset: null, accepted_at: "2026-12-18T10:00:00Z" };
  const asked = { message_id: "M-1", at, text: "why?" };
  const kept = { ...asked, answer: "Half an", cut_short: "interrupted" as const, parts: null };
  let hearings = 0;
  async function* hear() {
    hearings += 1;
    yield line("delta", { delta: "Half " });
    yield line("tool", { tool: { id: "c1", name: "no_such_tool", input: {}, client: true } });
    await sleep(10);
    if (hearings === 1) throw new TypeError("network error");
    yield line("tool_result", { tool: { id: "c1", ok: true, text: "done", images: [] } });
    yield line("delta", { delta: "an answ" });
  }
  let reads = 0;
  const conversation = attach({
    ask: async () => ({ message_id: "M-1", token: "K" }),
    hear,
    transcript: async () => {
      reads += 1;
      if (reads === 1) return { turns: [], more: false };
      return { turns: [reads === 2 ? { ...asked, token: "K" } : kept], more: false };
    },
    submitToolAnswer: async (_token, call, answer) => void submitted.push(`${call}: ${answer.text}`),
  });
  const questions: string[] = [];
  /** What the panel's `onAsk` does; only the first question is really asked. */
  const ask = (text: string) => {
    if (questions.push(text) === 1) void conversation.ask(text, { filesOnScreen: [] });
  };
  return { conversation, submitted, questions, ask };
};

const boxIn = (panel: HTMLElement) => panel.querySelector<HTMLTextAreaElement>('textarea[name="message"]')!;

/** Type `text` in the question box, after what is there. */
export const type = (panel: HTMLElement, text: string) => {
  const box = boxIn(panel);
  box.value += text;
  box.dispatchEvent(new Event("input", { bubbles: true }));
};

/** Press Enter in the question box. */
export const enter = (panel: HTMLElement) =>
  boxIn(panel).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

/** Press the button beside the box: Submit, or Stop while an answer is coming. */
export const press = (panel: HTMLElement, label: "Submit" | "Stop") =>
  panel.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();

/** What a drag or the clipboard brings: `files` by name, and perhaps text. Answers whether the panel took the event from the browser. */
const bring = (panel: HTMLElement, type: "drop" | "paste", carriedBy: "dataTransfer" | "clipboardData", names: string[], text = "") => {
  const files = names.map((name) => new File(["made up"], name, { type: "image/png" }));
  const items = files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file }));
  const types = [...(text ? ["text/plain"] : []), ...(files.length ? ["Files"] : [])];
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, carriedBy, { value: { files, items, types, getData: () => text } });
  boxIn(panel).dispatchEvent(event);
  return event.defaultPrevented;
};

/** Drop files on the question box. */
export const drop = (panel: HTMLElement, names: string[]) => bring(panel, "drop", "dataTransfer", names);

/** Paste into it. Cells copied from a spreadsheet are text and a picture of them. */
export const paste = (panel: HTMLElement, names: string[], text?: string) => bring(panel, "paste", "clipboardData", names, text);

/** What the panel shows: the bubbles, the box, why the last question was refused, and what it says of files put in the box. */
export const describe = (panel: HTMLElement) => ({
  button: panel.querySelector("[data-prompt-input-submit]")?.getAttribute("aria-label"),
  turns: [...panel.querySelectorAll<HTMLElement>("[data-turn]")].map((one) => one.textContent?.trim()),
  box: boxIn(panel).value,
  refused: panel.querySelector('[data-region="question-refused"]')?.textContent?.trim() ?? null,
  files: panel.querySelector('[data-region="files-not-taken"]')?.textContent?.trim().replace(/\s+/g, " ") ?? null,
});
