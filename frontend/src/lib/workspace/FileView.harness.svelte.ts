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
import { Maximized } from "./maximized.svelte";
import { RunHistory } from "./runs.svelte";
import { TextSize } from "./textsize.svelte";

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
 * and there is no room here to open -- `shared` staying undefined is exactly
 * the state of a file whose room has not answered, and everything this tests
 * is drawn in it.
 */
class Shared {
  readonly props = {};
  readonly file: Editor.Model;
  readonly source = SOURCE;
  readonly id = "entry-1";
  /** `$state` because the terminal reads it to draw. */
  executions = $state<unknown[]>([]);
  constructor(name: string) {
    this.file = new Editor.Model({
      name,
      parent: { path: "/home/pyodide" },
      source: SOURCE,
    });
  }
}

class Opened {
  id = "entry-1";
  path = $state("/home/pyodide/exercise.py");
  sharedText: Shared;

  constructor(name: string) {
    this.path = `/home/pyodide/${name}`;
    this.sharedText = new Shared(name);
  }

  share() {}
}

/**
 * The panel's props, for a file called `name` (a `.txt` has nothing to run,
 * and gets no terminal). `hidden` is told what `maximized.apply` was last
 * asked for -- the grid it would act on is a whole workspace away, so this
 * stands in for it.
 */
export const panel = (
  name: string,
  hidden: (to: boolean) => void = () => {},
) => {
  const maximized = new Maximized();
  maximized.apply = hidden;
  return {
    maximized,
    props: {
      params: {
        opened: new Opened(name) as never,
        workspace,
        kernelPool,
        textSize: new TextSize("documents", { remember: false }),
        runs: new RunHistory({ remember: false }),
        maximized,
        onFinished: () => {},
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
  const found = regionIn(panel, region);
  if (!found) throw new Error(`no ${region} in the panel`);
  return found;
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
export const settled = () => new Promise<void>((done) => setTimeout(done, 1500));
