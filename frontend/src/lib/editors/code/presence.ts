/**
 * Other people in a shared file, in its code editor: where each one's caret
 * is and what they have selected, in their color (`../people.ts`) and with
 * the name they gave, if any. This person's caret and selection go to them.
 *
 * Carried by the file room's Yjs awareness (`Room.awareness`), as the
 * whiteboard's cursors are, in the fields y-monaco and y-codemirror use:
 * `selection`, an `anchor` and a `head` that are each a Yjs relative
 * position, so a caret stays by its character whatever is typed around it;
 * and `user`, `{ name, color }`. Nothing of it is stored. Under
 * `COLLABORATION=none` a room has no awareness, and nobody is drawn.
 *
 * APART FROM THE BINDING (`binding.ts`), since a room's awareness is a new one
 * after every reconnect. Following it there would mean making the binding
 * again, which starts the editor's undo history over.
 */
import * as Y from "yjs";
import type { editor, IDisposable, IPosition } from "monaco-editor";

import { COLORS, colorIndexOf, colorOf } from "../people";
import { fromShown, toShown } from "../../line-ends";
import { placesOf } from "./places";

/**
 * The part of a Yjs awareness this needs. Liveblocks' awareness class is not
 * y-protocols', so it is described rather than imported. Liveblocks'
 * `getStates` also leaves this client out, where y-protocols' has it, so
 * this client is skipped by its id.
 */
export type Awareness = {
  getStates(): Map<number, unknown>;
  setLocalStateField(field: string, value: unknown): void;
  on(event: "change" | "destroy", listener: () => void): void;
  off(event: "change" | "destroy", listener: () => void): void;
};

/**
 * Who else is in a file and who this person is to them, as an editor reads
 * it: getters, so that reading them where Svelte watches follows them. A
 * room's awareness is a new one after every reconnect, and undefined while
 * it reaches nobody.
 */
export type Presence = {
  readonly awareness?: Awareness;
  /** The name this person gave, or "" for none (`lib/call/name.svelte.ts`). */
  readonly name: string;
};

/** Somebody else in the file, as this editor draws them: offsets in its text. */
export type Someone = {
  /** Their Yjs client id in the file's room: who they are there, and their color. */
  client: number;
  /** The name they gave, or "" when they gave none. */
  name: string;
  /** Where their selection started. */
  anchor: number;
  /** Where their caret is: `anchor` again when nothing is selected. */
  head: number;
};

/** The most of a name that is drawn. Names are typed by people. */
const LONGEST_NAME = 40;

/** A relative position that somebody sent, as an offset in `text`, if it is one there. */
const offsetIn = (text: Y.Text, sentPosition: unknown): number | undefined => {
  if (!sentPosition || typeof sentPosition !== "object" || !text.doc) return undefined;
  try {
    const at = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(sentPosition), text.doc);
    return at?.type === text ? at.index : undefined;
  } catch {
    // Not a position at all: another client's bug, which is no reason to
    // stop drawing everybody else.
    return undefined;
  }
};

/**
 * Everybody else with a caret in `text`, read from the room's awareness.
 *
 * Leaves out this client, anybody who has no caret or whose caret is in
 * something else, and a caret by a character this copy has not received
 * yet, until it has.
 */
export const othersIn = (awareness: Pick<Awareness, "getStates">, text: Y.Text): Someone[] => {
  const self = text.doc?.clientID;
  const others: Someone[] = [];
  awareness.getStates().forEach((state, client) => {
    if (client === self || !state || typeof state !== "object") return;
    const { selection, user } = state as { selection?: { anchor?: unknown; head?: unknown } | null; user?: { name?: unknown } };
    if (!selection || typeof selection !== "object") return;
    const anchor = offsetIn(text, selection.anchor);
    const head = offsetIn(text, selection.head);
    if (anchor === undefined || head === undefined) return;
    const name = typeof user?.name === "string" ? user.name.trim().slice(0, LONGEST_NAME) : "";
    others.push({ client, name, anchor, head });
  });
  return others.sort((one, other) => one.client - other.client);
};

/** The editor, as far as drawing people in it goes. */
export type PresenceEditor = Pick<
  editor.IStandaloneCodeEditor,
  | "getModel"
  | "getSelection"
  | "onDidChangeCursorSelection"
  | "createDecorationsCollection"
  | "addContentWidget"
  | "layoutContentWidget"
  | "removeContentWidget"
>;

/** `TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges`, without loading monaco to say it. */
const NEVER_GROWS = 1 as editor.TrackedRangeStickiness;
/** `ContentWidgetPositionPreference.ABOVE` and `.BELOW`: a name sits above the caret, or below it on the first line. */
const ABOVE_OR_BELOW = [1, 2] as editor.ContentWidgetPositionPreference[];

const STYLES = "remote-people";

/**
 * The rules that draw people, once per page. Made here from `COLORS` rather
 * than written in a stylesheet, so the whiteboard and this cannot drift
 * apart. A caret is drawn as y-monaco's demo draws one: a bar laid over the
 * text, which moves nothing.
 */
const addStyles = () => {
  if (typeof document === "undefined" || document.getElementById(STYLES)) return;
  const style = document.createElement("style");
  style.id = STYLES;
  style.textContent = [
    ".monaco-editor .remote-caret { position: absolute; height: 100%; margin-left: -1px; border-left: 2px solid var(--remote); box-sizing: border-box; pointer-events: none; }",
    ".monaco-editor .remote-selection { background-color: color-mix(in srgb, var(--remote) 25%, transparent); }",
    ".monaco-editor .remote-name { background-color: var(--remote); color: #fff; font: 600 10px/14px system-ui, sans-serif; padding: 0 4px; border-radius: 3px; white-space: nowrap; max-width: 16em; overflow: hidden; text-overflow: ellipsis; pointer-events: none; }",
    ...COLORS.map((color, index) => `.monaco-editor .remote-${index} { --remote: ${color}; }`),
  ].join("\n");
  document.head.append(style);
};

/** A person's name beside their caret: a content widget, which lays itself over the text. */
class NameLabel implements editor.IContentWidget {
  readonly node = document.createElement("div");
  position: IPosition = { lineNumber: 1, column: 1 };

  constructor(readonly client: number) {
    this.node.className = `remote-name remote-${colorIndexOf(client)}`;
    this.node.dataset.client = String(client);
  }

  getId = () => `remote-name-${this.client}`;
  getDomNode = () => this.node;
  getPosition = () => ({ position: this.position, preference: ABOVE_OR_BELOW });
}

/**
 * Draw everybody else's caret and selection in `editor`, bound to `text`, and
 * send this person's, with `name`, over `awareness`. Returns how to stop:
 * that takes this person's caret back from everybody else, and draws nobody.
 */
export const showPresence = (
  codeEditor: PresenceEditor,
  text: Y.Text,
  awareness: Awareness,
  name: string,
): IDisposable => {
  addStyles();
  const self = text.doc?.clientID ?? 0;
  const carets = codeEditor.createDecorationsCollection();
  const labels = new Map<number, NameLabel>();
  let stopped = false;
  /** Gone with its provider: it is not told anything more. */
  let ended = false;

  /**
   * This person's selection, as positions that stay by their characters.
   *
   * Sent only when it is somewhere else. Somebody else's typing moves the
   * caret on screen, and the binding puts it back by the same characters,
   * so it is the same selection; sending it again would send one update to
   * everybody for every key anybody presses.
   */
  let sentSelection = "";
  const send = () => {
    const selection = codeEditor.getSelection();
    const model = codeEditor.getModel();
    if (ended || !selection || !model) return;
    const said = text.toString();
    const at = (lineNumber: number, column: number) => fromShown(said, model.getOffsetAt({ lineNumber, column }));
    const anchor = at(selection.selectionStartLineNumber, selection.selectionStartColumn);
    const head = at(selection.positionLineNumber, selection.positionColumn);
    // By the binding's own rule, or somebody typing at this caret would send it again with every key.
    const { start, end } = placesOf(text, Math.min(anchor, head), Math.max(anchor, head));
    const [first, last] = [start, end].map((place) => Y.relativePositionToJSON(place));
    const now = head < anchor ? { anchor: last, head: first } : { anchor: first, head: last };
    const selectionJson = JSON.stringify(now);
    if (selectionJson === sentSelection) return;
    sentSelection = selectionJson;
    awareness.setLocalStateField("selection", now);
  };

  const draw = () => {
    scheduled = false;
    const model = codeEditor.getModel();
    if (stopped || !model) return;
    const said = text.toString();
    // Where they are on the screen, which has line feeds whatever the text has.
    const people = othersIn(awareness, text).map((one) => ({ ...one, anchor: toShown(said, one.anchor), head: toShown(said, one.head) }));
    carets.set(
      people.flatMap(({ client, anchor, head }) => {
        const shade = `remote-${colorIndexOf(client)}`;
        const caret = model.getPositionAt(head);
        const from = model.getPositionAt(Math.min(anchor, head));
        const to = model.getPositionAt(Math.max(anchor, head));
        return [
          ...(anchor === head
            ? []
            : [
                {
                  range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column },
                  options: { className: `remote-selection ${shade}`, stickiness: NEVER_GROWS },
                },
              ]),
          {
            range: { startLineNumber: caret.lineNumber, startColumn: caret.column, endLineNumber: caret.lineNumber, endColumn: caret.column },
            options: { beforeContentClassName: `remote-caret ${shade}`, stickiness: NEVER_GROWS },
          },
        ];
      }),
    );
    const namedClients = new Set<number>();
    for (const { client, name, head } of people) {
      if (!name) continue;
      namedClients.add(client);
      let label = labels.get(client);
      const fresh = label === undefined;
      label ??= new NameLabel(client);
      labels.set(client, label);
      label.node.textContent = name;
      label.position = model.getPositionAt(head);
      if (fresh) codeEditor.addContentWidget(label);
      else codeEditor.layoutContentWidget(label);
    }
    for (const [client, label] of labels)
      if (!namedClients.has(client)) {
        codeEditor.removeContentWidget(label);
        labels.delete(client);
      }
  };

  /**
   * Drawn once whatever set it off has finished: an awareness change, or a
   * change to the text, which moves carets and can bring the character one
   * was waiting on. By then the binding has put the change in the editor.
   */
  let scheduled = false;
  const redraw = () => {
    if (scheduled || stopped) return;
    scheduled = true;
    queueMicrotask(draw);
  };
  const end = () => {
    ended = true;
  };

  awareness.on("change", redraw);
  awareness.on("destroy", end);
  text.observe(redraw);
  const selectionListener = codeEditor.onDidChangeCursorSelection(send);
  awareness.setLocalStateField("user", { name, color: colorOf(self) });
  send();
  redraw();

  return {
    dispose: () => {
      if (stopped) return;
      stopped = true;
      selectionListener.dispose();
      text.unobserve(redraw);
      awareness.off("change", redraw);
      awareness.off("destroy", end);
      carets.clear();
      for (const label of labels.values()) codeEditor.removeContentWidget(label);
      labels.clear();
      if (!ended) awareness.setLocalStateField("selection", null);
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests. People in one file, each with a
// copy of its text, a y-protocols awareness, and an editor stood in for by
// what this asks of one: see `presence.harness.ts`. Ada is client 7, drawn in
// `remote-1`; Ben is 8, in `remote-2`.
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  aCaretStaysByItsCharacter,
  deliverItsCharacterLate,
  eachSeesTheOther,
  closeReopenAndLeave,
  nothingSentForSomebodyElsesTyping,
  onlyCaretsInThisText,
  selectAmongOtherLineEnds,
} from "./presence.harness";

declare namespace showPresence {
  /**
   * Ada selects "hello": Ben sees it shaded in her color, her caret at its
   * end and her name above the caret. Ada sees Ben's caret where his file
   * opened, with no name, since he gave none.
   */
  export type EachSeesTheOther = Expect<
    Invoke<typeof eachSeesTheOther, []>,
    "=",
    {
      ada: ["caret 1:1 remote-2"];
      ben: ["selection 1:8-1:13 remote-1", "caret 1:13 remote-1", "name Ada 1:13 remote-1"];
    }
  >;

  /** A caret stays by its character: a line added above moves it down a line. */
  export type StaysByItsCharacter = Expect<
    Invoke<typeof aCaretStaysByItsCharacter, []>,
    "=",
    {
      before: ["caret 2:8 remote-1", "name Ada 2:8 remote-1"];
      after: ["caret 3:8 remote-1", "name Ada 3:8 remote-1"];
    }
  >;

  /** Lines that end in two characters in the text, and in one on the screen, put nobody's caret beside where it is. */
  export type OtherLineEnds = Expect<
    Invoke<typeof selectAmongOtherLineEnds, []>,
    "=",
    { sent: "bye"; shown: ["selection 3:8-3:11 remote-1", "caret 3:11 remote-1", "name Ada 3:11 remote-1"] }
  >;

  /**
   * Somebody else's typing moves a caret on screen and not in the text, so
   * nothing is sent for it, not even when it is typed right at the caret:
   * only a caret that moves is sent.
   */
  export type NothingSentForOthersTyping = Expect<
    Invoke<typeof nothingSentForSomebodyElsesTyping, []>,
    "=",
    { afterTheirTyping: 0; afterTypingAtHers: 0; afterShesMoved: 1 }
  >;

  /**
   * Closing the file takes a caret back from everybody and leaves no
   * listener on the editor; opening it again shows the caret where it is.
   * Somebody whose connection goes is gone from everybody's editor.
   */
  export type GoneWhenTheyGo = Expect<
    Invoke<typeof closeReopenAndLeave, []>,
    "=",
    {
      bothIn: { ada: ["caret 1:1 remote-2", "name Ben 1:1 remote-2"]; ben: ["caret 1:4 remote-1", "name Ada 1:4 remote-1"] };
      adaClosedIt: { ada: []; ben: []; adaListenerCount: 0 };
      adaOpenedItAgain: { ada: ["caret 1:1 remote-2", "name Ben 1:1 remote-2"]; ben: ["caret 1:4 remote-1", "name Ada 1:4 remote-1"] };
      benLeft: { ada: [] };
    }
  >;

  /**
   * A caret by a character this copy has not received is not drawn until
   * the character arrives, and then it is drawn by it.
   */
  export type OnceItsCharacterArrives = Expect<
    Invoke<typeof deliverItsCharacterLate, []>,
    "=",
    { before: []; after: ["caret 1:2 remote-2", "name Ben 1:2 remote-2"] }
  >;
}

declare namespace othersIn {
  /**
   * Only other clients' carets in this text, with their names trimmed: not
   * this client's own, not one in another text, not what is no position,
   * and not a client with no caret. A name that is not a string is none.
   */
  export type OnlyCaretsInThisText = Expect<
    Invoke<typeof onlyCaretsInThisText, []>,
    "=",
    [{ client: 2; name: "Ada"; anchor: 2; head: 5 }, { client: 9; name: ""; anchor: 4; head: 4 }]
  >;
}
