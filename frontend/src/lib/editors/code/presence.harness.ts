/**
 * What `presence.ts`'s tests call: people in one shared file, each with a copy
 * of its text and an awareness (y-protocols', as Y-Sweet's provider has), the
 * copies and awarenesses hearing each other at once. Each person's editor is
 * stood in for by what presence asks of one, and what it was told to draw is
 * read back the way a person reads it: `caret 1:13 remote-1`. No monaco.
 * Imported by `presence.ts` as a type only.
 */
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";

import { lineFeeds } from "../../line-ends";
import { othersIn, showPresence, type PresenceEditor } from "./presence";

const TEXT = "print('hello')\nprint('bye')\n";

/** Whatever was set off by a change -- an awareness's, a text's -- has been drawn. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** An editor over `text`, as presence sees one, and what it has been told to draw. */
const editorOver = (text: Y.Text) => {
  const lines = () => lineFeeds(text.toString()).split("\n");
  const model = {
    getOffsetAt: ({ lineNumber, column }: { lineNumber: number; column: number }) =>
      lines()
        .slice(0, lineNumber - 1)
        .reduce((offset, line) => offset + line.length + 1, 0) +
      column -
      1,
    getPositionAt: (offset: number) => {
      let lineNumber = 1;
      for (const line of lines()) {
        if (offset <= line.length) return { lineNumber, column: offset + 1 };
        offset -= line.length + 1;
        lineNumber += 1;
      }
      return { lineNumber, column: 1 };
    },
  };
  let selection = { selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 };
  const selectionListeners = new Set<() => void>();
  type Decoration = {
    range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
    options: { className?: string; beforeContentClassName?: string };
  };
  type Label = { getId: () => string; getDomNode: () => HTMLElement; getPosition: () => { position: { lineNumber: number; column: number } } };
  let decorations: Decoration[] = [];
  const labels = new Map<string, Label>();
  const editor = {
    getModel: () => model,
    getSelection: () => selection,
    onDidChangeCursorSelection: (listener: () => void) => {
      selectionListeners.add(listener);
      return { dispose: () => selectionListeners.delete(listener) };
    },
    createDecorationsCollection: () => ({
      set: (next: Decoration[]) => void (decorations = next),
      clear: () => void (decorations = []),
    }),
    addContentWidget: (label: Label) => void labels.set(label.getId(), label),
    layoutContentWidget: () => {},
    removeContentWidget: (label: Label) => void labels.delete(label.getId()),
  } as unknown as PresenceEditor;

  /** The person puts their caret at `head`, having selected from `anchor`. */
  const select = (anchor: number, head = anchor) => {
    const from = model.getPositionAt(anchor);
    const to = model.getPositionAt(head);
    selection = {
      selectionStartLineNumber: from.lineNumber,
      selectionStartColumn: from.column,
      positionLineNumber: to.lineNumber,
      positionColumn: to.column,
    };
    selectionListeners.forEach((listener) => listener());
  };

  const at = ({ lineNumber, column }: { lineNumber: number; column: number }) => `${lineNumber}:${column}`;
  /** What this editor shows of other people, as a person reads it off the screen. */
  const readScreen = () => [
    ...decorations.map(({ range, options }) =>
      options.className
        ? `selection ${at({ lineNumber: range.startLineNumber, column: range.startColumn })}-${at({ lineNumber: range.endLineNumber, column: range.endColumn })} ${options.className.split(" ")[1]}`
        : `caret ${at({ lineNumber: range.startLineNumber, column: range.startColumn })} ${options.beforeContentClassName?.split(" ")[1]}`,
    ),
    ...[...labels.values()].map(
      (label) => `name ${label.getDomNode().textContent} ${at(label.getPosition().position)} ${label.getDomNode().className.split(" ")[1]}`,
    ),
  ];
  return { editor, select, readScreen, countListeners: () => selectionListeners.size };
};

/** Somebody in the file: their copy of its text, their awareness and their editor. */
const somebody = (client: number) => {
  const doc = new Y.Doc();
  doc.clientID = client;
  const text = doc.getText("content");
  const awareness = new Awareness(doc);
  return { doc, text, awareness, ...editorOver(text) };
};
type Somebody = ReturnType<typeof somebody>;

/** The origin of what one person heard from another, which they do not pass on. */
const RELAY = "relay";

/** Each hears everything the others' copies and awarenesses say, at once. */
const together = (...people: Somebody[]) => shareText(TEXT, people);

const shareText = (source: string, people: Somebody[]) => {
  people[0].text.insert(0, source);
  for (const one of people)
    for (const other of people) {
      if (one === other) continue;
      Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(one.doc), RELAY);
      one.doc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== RELAY) Y.applyUpdate(other.doc, update, RELAY);
      });
      one.awareness.on("update", ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
        if (origin === RELAY) return;
        applyAwarenessUpdate(other.awareness, encodeAwarenessUpdate(one.awareness, [...added, ...updated, ...removed]), RELAY);
      });
    }
  return people;
};

const sendHome = (...people: Somebody[]) => people.forEach(({ awareness }) => awareness.destroy());

/**
 * Ada (client 7) selects "hello" from left to right; Ben (8) has the file
 * open with his caret where it opened. What each one's editor shows.
 */
export const eachSeesTheOther = async () => {
  const [ada, ben] = together(somebody(7), somebody(8));
  showPresence(ada.editor, ada.text, ada.awareness, "Ada");
  showPresence(ben.editor, ben.text, ben.awareness, "");
  ada.select(7, 12);
  await settle();
  sendHome(ada, ben);
  return { ada: ada.readScreen(), ben: ben.readScreen() };
};

/**
 * Ada's caret is at the start of "bye", and Ben adds a line at the top:
 * where his editor shows her caret, before and after.
 */
export const aCaretStaysByItsCharacter = async () => {
  const [ada, ben] = together(somebody(7), somebody(8));
  showPresence(ada.editor, ada.text, ada.awareness, "Ada");
  showPresence(ben.editor, ben.text, ben.awareness, "Ben");
  ada.select(TEXT.indexOf("bye"));
  await settle();
  const before = ben.readScreen();
  ben.text.insert(0, "# greetings\n");
  await settle();
  sendHome(ada, ben);
  return { before, after: ben.readScreen() };
};

/** Ada selects "bye", two lines down in a file whose lines end as Windows ends them: what Ben's editor shows. */
export const selectAmongOtherLineEnds = async () => {
  const [ada, ben] = shareText(`# greetings\n${TEXT}`.replaceAll("\n", "\r\n"), [somebody(7), somebody(8)]);
  showPresence(ada.editor, ada.text, ada.awareness, "Ada");
  showPresence(ben.editor, ben.text, ben.awareness, "Ben");
  const at = `# greetings\n${TEXT}`.indexOf("bye");
  ada.select(at, at + "bye".length);
  const { anchor, head } = othersIn(ada.awareness, ben.text)[0];
  await settle();
  sendHome(ada, ben);
  return { sent: ben.text.toString().slice(anchor, head), shown: ben.readScreen() };
};

/**
 * Ben types five characters above Ada's caret, each moving it on her
 * screen as the binding does: how many updates her awareness sends meanwhile.
 */
export const nothingSentForSomebodyElsesTyping = async () => {
  const [ada, ben] = together(somebody(7), somebody(8));
  showPresence(ada.editor, ada.text, ada.awareness, "Ada");
  ada.select(TEXT.indexOf("bye"));
  let sentCount = 0;
  ada.awareness.on("update", (_: unknown, origin: unknown) => void (origin === "local" && (sentCount += 1)));
  for (const character of "hello") {
    ben.text.insert(0, character);
    ada.select(ada.text.toString().indexOf("bye"));
  }
  const afterTheirTyping = sentCount;
  const hers = ada.text.toString().indexOf("bye");
  for (const character of "good") {
    ben.text.insert(hers, character);
    ada.select(hers);
  }
  const afterTypingAtHers = sentCount;
  ada.select(0);
  const afterShesMoved = sentCount;
  sendHome(ada, ben);
  return { afterTheirTyping, afterTypingAtHers, afterShesMoved };
};

/**
 * Ada has her caret in the file and closes it, then opens it again; then
 * Ben's connection goes, and his room is left after. What each editor shows
 * at each step, and how many listeners Ada's closed editor still had.
 */
export const closeReopenAndLeave = async () => {
  const [ada, ben] = together(somebody(7), somebody(8));
  const adas = showPresence(ada.editor, ada.text, ada.awareness, "Ada");
  const bens = showPresence(ben.editor, ben.text, ben.awareness, "Ben");
  ada.select(3);
  await settle();
  const bothIn = { ada: ada.readScreen(), ben: ben.readScreen() };
  adas.dispose();
  await settle();
  const adaClosedIt = { ada: ada.readScreen(), ben: ben.readScreen(), adaListenerCount: ada.countListeners() };
  showPresence(ada.editor, ada.text, ada.awareness, "Ada");
  await settle();
  const adaOpenedItAgain = { ada: ada.readScreen(), ben: ben.readScreen() };
  // What a provider's awareness does when the provider goes: it says this
  // client is gone, then hears nothing more.
  ben.awareness.destroy();
  bens.dispose();
  await settle();
  const benLeft = { ada: ada.readScreen() };
  sendHome(ada);
  return { bothIn, adaClosedIt, adaOpenedItAgain, benLeft };
};

/**
 * Ben's caret is by "zz" Cy (9) typed, which Ben has but Ada has not had
 * yet: what Ada's editor shows before and after it reaches her.
 */
export const deliverItsCharacterLate = async () => {
  const [ada, ben] = together(somebody(7), somebody(8));
  const late: Uint8Array[] = [];
  const cy = somebody(9);
  Y.applyUpdate(cy.doc, Y.encodeStateAsUpdate(ada.doc));
  cy.doc.on("update", (update: Uint8Array) => late.push(update));
  cy.text.insert(0, "zz");
  Y.applyUpdate(ben.doc, Y.encodeStateAsUpdate(cy.doc), RELAY);
  showPresence(ada.editor, ada.text, ada.awareness, "Ada");
  showPresence(ben.editor, ben.text, ben.awareness, "Ben");
  ben.select(1);
  await settle();
  const before = ada.readScreen();
  for (const update of late) Y.applyUpdate(ada.doc, update, RELAY);
  await settle();
  sendHome(ada, ben, cy);
  return { before, after: ada.readScreen() };
};

/**
 * What another client may have put in the awareness, read for one text:
 * a good caret, one in another text, ones that are no positions at all,
 * none, and this client's own.
 */
export const onlyCaretsInThisText = () => {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const text = doc.getText("content");
  text.insert(0, TEXT);
  const there = (at: number, type = text) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(type, at));
  doc.getText("elsewhere").insert(0, "elsewhere");
  const states = new Map<number, unknown>([
    [1, { selection: { anchor: there(0), head: there(0) }, user: { name: "me" } }],
    [2, { selection: { anchor: there(2), head: there(5) }, user: { name: "  Ada  " } }],
    [3, { selection: { anchor: there(1, doc.getText("elsewhere")), head: there(1, doc.getText("elsewhere")) } }],
    [4, { selection: { anchor: "here", head: 3 } }],
    [5, { selection: { anchor: { item: { client: "x" } }, head: {} } }],
    [6, { user: { name: "no caret" } }],
    [7, { selection: null }],
    [8, null],
    [9, { selection: { anchor: there(4), head: there(4) }, user: { name: 42 } }],
  ]);
  return othersIn({ getStates: () => states }, text);
};
