/**
 * The terminal under a runnable file, as `FileView.svelte` lays it out: the
 * editor above, the terminal below, and a handle between them.
 *
 * `TerminalSplit` is where the boundary is and when the bottom pane exists:
 * the terminal comes and goes with the file's name, shuts down to its own
 * header and opens again. `runOnKeys` is the keys in the editor that run the
 * file. The two panes themselves are `FileView`'s snippets -- the editor, and
 * the `Runner.svelte` under it.
 */
import { untrack, type Snippet } from "svelte";
import { LayoutPriority, type ISplitviewPanel } from "dockview";
import type { editor } from "monaco-editor";
import type { PanelProps, ViewAPI } from "../dockview";
import type { TextSize } from "./textsize.svelte";

type Pane = Snippet<[PanelProps<"split", {}>]>;

/** The splitview: the `document` pane above, and the `terminal` pane under it. */
export type Split = ViewAPI<"split", { document: Pane; terminal: Pane }>;

/** The smallest the terminal goes: its own header, and nothing else.
 *  Scaled, because that header grows with the panel's text size and a
 *  36px floor under a 24px row clips the buttons off it. */
const SHUT = 36;

/** The height it opens at, and the floor under that: a third of the panel,
 *  and never less than enough for a couple of lines of output. */
const ROOMY = 0.3;
const LEAST_USEFUL = 112;

/**
 * THE EDITOR AND THE TERMINAL, WITH A HANDLE BETWEEN THEM.
 *
 * They used to be two rows of a grid at `1fr` and `30%`, which is a share
 * of the panel decided here and unarguable from the outside: a student
 * reading a long traceback got a third of the height for it and no way to
 * ask for more, and one who had finished with the output could not get the
 * rows back for their code. A splitview is the same two boxes with the
 * boundary handed over -- drag it, or use the terminal's own button to put
 * it away and bring it back.
 *
 * The EDITOR is the one that grows: `LayoutPriority.High` with proportional
 * layout off means a panel that gets wider or a window that gets taller
 * gives the space to the code, and the terminal stays the height it was put
 * at. The opposite -- a terminal that grows with the window -- is how a log
 * ends up taking half the screen by the end of a lesson.
 *
 * Made while its component is being set up: it follows `runnable` and
 * `textSize` with effects of its own.
 */
export class TerminalSplit {
  readonly #runnable: () => boolean;
  readonly #textSize: () => TextSize;

  /** Undefined until the splitview has its first panel, which is what the
   *  terminal is added AFTER -- panels stack in the order they arrive. */
  view = $state<Split>();
  terminal = $state<ISplitviewPanel>();
  /** Whether the terminal is down to its header. See the constructor. */
  collapsed = $state(false);

  /** The terminal's floor, at the panel's text size. */
  shut = $derived.by(() => Math.round(SHUT * this.#textSize().scale));

  /**
   * The height to put the terminal back at.
   *
   * Followed rather than recorded at the moment of collapsing, because the
   * splitter is draggable: somebody who drags it almost shut and then presses
   * the button should get back the height they last chose, not the one this
   * component would have picked for them.
   */
  #reopenAt = 0;

  /**
   * @param runnable Whether the file can be run, as its name says now.
   * @param textSize The size the panel's text is drawn at.
   */
  constructor(runnable: () => boolean, textSize: () => TextSize) {
    this.#runnable = runnable;
    this.#textSize = textSize;

    /**
     * The terminal comes and goes with the file's name.
     *
     * A `.py` renamed to `.txt` has nothing to run, and the panel goes; renamed
     * back, it returns. Only the terminal is added and removed -- the editor
     * stays mounted throughout, which is the whole reason this is one splitview
     * with a panel added rather than two different layouts. Remounting monaco
     * to rename a file would throw away the cursor, the scroll position and the
     * undo stack along with it.
     */
    $effect(() => {
      const api = this.view;
      const isRunnable = this.#runnable();
      if (api === undefined) return;
      /** Read without subscribing: this effect is what SETS it, and a read that
       *  subscribed would schedule itself again on its own answer. */
      const existing = untrack(() => this.terminal);

      if (!isRunnable) {
        if (existing !== undefined) {
          api.removePanel(existing);
          this.terminal = undefined;
        }
        return;
      }
      if (existing !== undefined) return;

      let alive = true;
      void api
        .addSnippetPanel(
          "terminal",
          {},
          {
            size: Math.max(LEAST_USEFUL, Math.round(api.height * ROOMY)),
            minimumSize: untrack(() => this.shut),
            priority: LayoutPriority.Low,
          },
        )
        .then(({ panel }) => {
          if (!alive) return api.removePanel(panel);
          this.terminal = panel;
        })
        .catch(() => undefined);

      return () => {
        alive = false;
      };
    });

    /**
     * Whether the terminal is shut, answered by its height rather than by which
     * button was last pressed -- so dragging the splitter down to the header
     * turns the button into "open" without anybody telling it, and dragging it
     * back turns it round again.
     */
    $effect(() => {
      const panel = this.terminal;
      if (panel === undefined) return;
      const floor = this.shut;
      const settle = (height: number) => {
        this.collapsed = height <= floor + 1;
        if (!this.collapsed) this.#reopenAt = height;
      };
      settle(panel.api.height);
      const subscription = panel.api.onDidDimensionsChange(({ height }) =>
        settle(height),
      );
      return () => subscription.dispose();
    });

    /** The floor follows the text size, or a terminal turned up for a lecture
     *  theater is shut to a height its own buttons no longer fit in. */
    $effect(() => {
      const floor = this.shut;
      const panel = this.terminal;
      if (panel === undefined) return;
      panel.api.setConstraints({ minimumSize: floor });
      if (untrack(() => this.collapsed)) panel.api.setSize({ size: floor });
    });
  }

  /** The splitview is up: the editor's pane goes in first, and the terminal follows it. */
  ready = async (api: Split) => {
    await api.addSnippetPanel(
      "document",
      {},
      {
        priority: LayoutPriority.High,
      },
    );
    this.view = api;
  };

  /** Shut the terminal down to its header, or open it to where it was. */
  collapse = (to: boolean) => {
    const panel = this.terminal;
    if (panel === undefined) return;
    panel.api.setSize({
      size: to ? this.shut : Math.max(this.#reopenAt, LEAST_USEFUL),
    });
  };
}

/**
 * The keys that run the file, for somebody whose hands are in the editor.
 *
 * SAVE RUNS IT. There is nothing to save -- what is typed is already in the
 * room and already what the kernel reads -- so ctrl/cmd+S is a key people
 * press out of habit that would otherwise offer to write the page to disk.
 * Shift+Enter is the other one those hands already know, from every
 * notebook they have used.
 *
 * ON THE EDITOR, not on the window: this is what somebody typing meant, and
 * a document being read or a question being written to the tutor is not.
 * Both are stopped as well as prevented -- prevented so the browser's save
 * dialog stays shut, stopped so the workbench underneath does not also act
 * on a key that has already been answered here.
 *
 * Bound while there are both an editor and a terminal; call it while the
 * component is being set up.
 */
export const runOnKeys = (
  editorOf: () => editor.IStandaloneCodeEditor | undefined,
  runnerOf: () => { run: () => Promise<unknown> } | undefined,
) => {
  $effect(() => {
    const editor = editorOf();
    const runner = runnerOf();
    if (editor === undefined || runner === undefined) return;
    const subscription = editor.onKeyDown((event) => {
      const key = event.browserEvent.key;
      const isSaveKey =
        (event.ctrlKey || event.metaKey) && key.toLowerCase() === "s";
      /** Plain shift: ctrl+shift+enter is the editor's own, and stays it. */
      const isRunKey =
        event.shiftKey && key === "Enter" && !event.ctrlKey && !event.metaKey;
      if (!isSaveKey && !isRunKey) return;
      event.preventDefault();
      event.stopPropagation();
      /** Refused while a run is going -- see `run` in `Runner.svelte`. */
      void runner.run();
    });
    return () => subscription.dispose();
  });
};
