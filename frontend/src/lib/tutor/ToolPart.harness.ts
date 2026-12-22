/**
 * What `ToolPart.svelte`'s test snippets are handed, as `h`: a conversation
 * over a stand-in workspace whose transcript holds one answer that offered
 * two changes, and which keeps what it is told the person did with them.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import { onTestFinished } from "vitest";
import type { AnswerEvent, Turn as TurnRecord, Workspace } from "../wsfs/";
import { code } from "./code.svelte";
import { Conversation, type Part } from "./conversation.svelte";

export { sleep } from "$lib/harness";

const makeProposal = (id: string, find: string): Part => ({
  type: "tool",
  id,
  name: "propose_edit",
  input: { path: "main.py", find, replace: `${find}  # fixed`, why: "" },
  result: { ok: true, text: "Offered.", images: [], data: { status: "proposed", path: "main.py", line: 1 } },
});

/** One question, answered with words and two offered changes: the first applied on an earlier visit. */
const EXCHANGE: TurnRecord = {
  message_id: "M-1",
  at: { minted_at: null, offset: null, accepted_at: "2026-12-18T10:00:00Z" },
  text: "can you fix it?",
  files_on_screen: [],
  answer: "Here are two fixes.",
  parts: [{ type: "text", text: "Here are two fixes." }, makeProposal("c1", "a = 1"), makeProposal("c2", "b = 2")],
  choices: { c1: "applied" },
};

/**
 * A conversation not yet attached, and the stand-in workspace it is to be
 * attached to (`attach`, in the test): its transcript is `EXCHANGE`, its one
 * new answer is `stream`, and it keeps every choice it is told in `choices`.
 */
export const makeConversation = (stream: () => AsyncIterable<AnswerEvent> = async function* () {}) => {
  const choices: unknown[] = [];
  const workspace = {
    tutor: {
      transcript: async () => ({ turns: [EXCHANGE], more: false }),
      submitCardChoice: async (cardChoice: unknown) => void choices.push(cardChoice),
      ask: async () => ({ message_id: "M-2", token: "K" }),
      hear: stream,
      submitToolAnswer: async () => undefined,
    },
    watch: () => () => undefined,
  } as unknown as Workspace;
  const conversation = new Conversation();
  return { conversation, choices, attach: () => conversation.attach(workspace, (entry) => entry) };
};

/**
 * An answer that offers a change, then waits for `more()` before its last
 * words: a card can be pressed while it is still arriving.
 */
export const makeAnswer = () => {
  let more!: () => void;
  const after = new Promise<void>((go) => (more = go));
  const line = (type: AnswerEvent["type"], more: Partial<AnswerEvent>): AnswerEvent => ({ type, delta: "", text: "", ...more });
  async function* stream() {
    const input = { path: "main.py", find: "c = 3", replace: "c = 3  # fixed", why: "" };
    yield line("tool", { tool: { id: "c3", name: "propose_edit", input, client: false } });
    yield line("tool_result", { tool: { id: "c3", ok: true, text: "Offered.", images: [], data: { status: "proposed" } } });
    await after;
    yield line("delta", { delta: "Press Apply." });
    yield line("end", { text: "Press Apply." });
  }
  return { stream, more: () => more() };
};

/** The workspace's hands for the cards' Apply, for this test: every apply works. */
export const hands = () =>
  onTestFinished(
    code.register({
      files: () => ["main.py"],
      refusal: () => undefined,
      text: async () => "",
      show: async () => true,
      apply: async () => ({ ok: true }),
      create: async () => ({ ok: true }),
    }),
  );

const cardsIn = (panel: HTMLElement) => [...panel.querySelectorAll<HTMLElement>('[data-region="tool-proposal"]')];

/** Each card in the panel, as the state it is drawn in. */
export const cards = (panel: HTMLElement) => cardsIn(panel).map((card) => card.dataset.state);

/** Click the button with this `data-region` on the panel's `index`th card. */
export const press = (panel: HTMLElement, index: number, region: string) => {
  const button = cardsIn(panel)[index]?.querySelector<HTMLButtonElement>(`[data-region="${region}"]`);
  if (!button) throw new Error(`no ${region} button on card ${index}`);
  button.click();
};
