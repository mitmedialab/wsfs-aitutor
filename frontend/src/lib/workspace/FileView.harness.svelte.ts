/**
 * What `FileView.svelte`'s test snippets are handed, as `h`. Imported by the
 * component as a type only, so it never reaches a build. A `.svelte.ts`
 * because the stand-in open file below holds `$state`.
 *
 * These tests run ON A PAGE ONLY (`npm run report`), never under Vitest:
 * `FileView` mounts a monaco editor, and monaco cannot even be imported under
 * jsdom (it asks the document for `queryCommandSupported` as it loads, and
 * imports its own stylesheets). `vite.config.ts` leaves this component out of
 * the Vitest run for that reason, and says so.
 */
import type { ComponentProps } from "svelte";
import type FileView from "./FileView.svelte";
/**
 * Dockview's stylesheet, as the workspace loads it (`Workspace.svelte`):
 * this panel is a splitview, and without it a sash is an unstyled div --
 * no `ns-resize` cursor, nothing to grab. The old harness had it by accident,
 * because its own page was drawn with dockview.
 */
import "../dockview/styles/dockview.css";
import { Editor } from "../editors/code";
import { Maximization } from "./maximized.svelte";
import { RunHistory } from "./runs.svelte";
import { TextSize } from "./textsize.svelte";
import type { WatchedState } from "../client";
import { stateOf, textOf, createWatchedFiles } from "../editors/settings/SettingsView.harness";

export { frames, needsRealLayout, sleep } from "$lib/harness";

/**
 * A workspace that answers nothing.
 *
 * `read` never settles on purpose: the panel asks for the file's content on
 * mount and shares whatever comes back, and these tests hand it the shared
 * text up front so that what is under test is the LAYOUT rather than the
 * round trip that fills it.
 */
const workspace = {
  read: () => new Promise<never>(() => {}),
  watch: () => () => {},
} as never;

/** Nothing here presses Run; a pool that never answers is enough. */
const kernelPool = { use: () => new Promise<never>(() => {}) } as never;

const SOURCE = [
  "def total(prices):",
  '    """Add up a shopping list."""',
  "    running = 0",
  "    for price in prices:",
  "        running += price",
  "    return running",
  "",
  "",
  "print(total([12, 40, 56]))",
].join("\n");

/**
 * What `FileView` reads out of an open file. Shaped rather than constructed,
 * because the real `SharedTextFile` opens a Liveblocks room in its constructor
 * and there is no room here to open -- `room` staying undefined is exactly
 * the state of a file whose room has not answered, and everything this tests
 * is drawn in it.
 */
class StandInSharedText {
  readonly props = {};
  readonly file: Editor.Model;
  readonly source: string;
  readonly id = "entry-1";
  /** `$state` because the terminal reads it to draw. */
  executions = $state<unknown[]>([]);
  /**
   * The file's room, when the test gives the file one: ready, and holding
   * `source` as its text. A structured editor draws only from a room.
   */
  readonly room:
    | { ready: true; attached: true; speaks: true; isLive: true; isCaughtUp: true; text: ReturnType<typeof textOf> }
    | undefined;
  constructor(name: string, source = SOURCE, room = false) {
    this.source = source;
    this.file = new Editor.Model({
      name,
      parent: { path: "/home/pyodide" },
      source,
    });
    this.room = room ? { ready: true, attached: true, speaks: true, isLive: true, isCaughtUp: true, text: textOf(source) } : undefined;
  }
  reportWrite() {}
  readonly dirty = false;
  unansweredSince() {}
}

class StandInOpenFile {
  id = "entry-1";
  path = $state("/home/pyodide/exercise.py");
  sharedText: StandInSharedText;

  constructor(name: string, { path, source, room }: FileSetup = {}) {
    this.path = path ?? `/home/pyodide/${name}`;
    this.sharedText = new StandInSharedText(name, source, room);
  }

  share() {}
}

/** Where the file is and what it holds, when not a `.py` under `/home/pyodide`. */
type FileSetup = {
  /** Its path in the workspace: `settings.json` is at its root. */
  path?: string;
  source?: string;
  /** Give it a ready room holding `source`. */
  room?: boolean;
};

/**
 * The panel's props, for a file called `name` (a `.txt` has nothing to run,
 * and gets no terminal). `hide` is told what `maximization.apply` was last
 * asked for -- the grid it would act on is a whole workspace away, so this
 * stands in for it.
 */
export const panel = (
  name: string,
  hide: (to: boolean) => void = () => {},
  { watchedStates, ...setup }: FileSetup & { watchedStates?: WatchedState[] } = {},
) => {
  const maximization = new Maximization();
  maximization.apply = hide;
  return {
    maximization,
    props: {
      params: {
        openFile: new StandInOpenFile(name, setup) as never,
        ...(watchedStates && { watchedFiles: createWatchedFiles(watchedStates).watchedFiles }),
        workspace,
        kernelPool,
        textSize: new TextSize("documents", { remember: false }),
        runs: new RunHistory({ remember: false }),
        maximization,
        onRunEnd: () => {},
      },
      // Not read by the panel; a dock hands them in, and nothing here is one.
      api: undefined as never,
      containerApi: undefined as never,
    } as ComponentProps<typeof FileView>,
  };
};

export const regionIn = (panel: HTMLElement, region: string) =>
  panel.querySelector<HTMLElement>(`[data-region="${region}"]`);

export const mustFind = (panel: HTMLElement, region: string): HTMLElement => {
  const element = regionIn(panel, region);
  if (!element) throw new Error(`no ${region} in the panel`);
  return element;
};

export const heightOf = (panel: HTMLElement, region: string) =>
  Math.round(mustFind(panel, region).getBoundingClientRect().height);

/** The handles dockview draws between the panels of a splitview. */
export const sashesIn = (panel: HTMLElement) => [
  ...panel.querySelectorAll<HTMLElement>(".dv-sash"),
];

/**
 * Long enough for the splitview to have added its panels, which is two
 * awaited calls rather than a render -- and for monaco, which is slower than
 * anything else on this page and is what the editor half is made of.
 */
export const waitForLayout = () => new Promise<void>((resolve) => setTimeout(resolve, 1500));

/** A made-up activity's `settings.json`, and the watched list that names it with its schema. */
export const SETTINGS_TEXT = textOf().toString();
export const WATCHED_STATES = [stateOf()];
