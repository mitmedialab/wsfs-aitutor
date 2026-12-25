<!--
  @component
  A Monaco editor for one file, with Python and C/C++ language services.
  Bound to `file.sourceSync` (a Y.Text) when it has one, so every editor on
  that text shows the same thing; otherwise it opens on `file.source`. Fills
  its parent. A file renamed or moved takes its editor with it, caret,
  keyboard and all.

  ```svelte
  <Editor.Component {file} size={16} />
  ```
-->
<script lang="ts" module>
  import "@codingame/monaco-vscode-python-default-extension";
  import "@codingame/monaco-vscode-cpp-default-extension";
  import "@codingame/monaco-vscode-go-default-extension";
  import "@codingame/monaco-vscode-rust-default-extension";
  import { MonacoEditorLanguageClientWrapper } from "monaco-editor-wrapper";
  import { configureDefaultWorkerFactory } from "monaco-editor-wrapper/workers/workerLoaders";
  import { getMonacoEnvironmentEnhanced } from "monaco-languageclient/vscode/services";
  import * as monaco from "monaco-editor";
  import { untrack } from "svelte";
  import type { EditableFile } from "./models.svelte";
  import { analyze, prepare, markServicesStarted, workspace } from "./workspace";
  import { relative } from "./utils";
  import { languageFeatures, languageFeatureOptions } from "./features.svelte";
  import { EditorBinding } from "./binding";
  import { SharedUndo } from "./undo";
  import { showPresence } from "./presence";

  /** Handed each editor as it is made; what it returns is disposed with the editor. */
  export type OnEditor = (
    editor: monaco.editor.IStandaloneCodeEditor,
  ) => monaco.IDisposable;

  type Attachable = Pick<EditableFile, "path" | "source" | "sourceSync">;

  /**
   * Y.Text and the monaco model must agree on every offset, and they only do
   * when a line break is the same width in both.
   *
   * Monaco normalizes line breaks to ONE sequence per model, so a Y.Text that
   * mixes "\r\n" and "\n" (or that is "\r\n" in a model that has been told
   * otherwise) is one character longer per odd line break than the model
   * showing it. y-monaco translates between the two with `getOffsetAt` /
   * `getPositionAt`, so every edit after the first odd break lands a character
   * away from where it was made: the screen is right, the shared text is not,
   * and the run executes the shared text.
   *
   * Carriage returns are dropped rather than the line feeds rewritten because
   * deleting a character is idempotent across collaborators doing it at once,
   * where re-inserting one is not.
   */
  const stripCarriageReturns = (text: NonNullable<Attachable["sourceSync"]>) => {
    const value = text.toString();
    if (!value.includes("\r")) return;
    text.doc?.transact(() => {
      for (let at = value.length - 1; at >= 0; at--)
        if (value[at] === "\r") text.delete(at, 1);
    });
  };


  /**
   * Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z (Cmd on a Mac) in a bound editor step
   * through its `SharedUndo`, never Monaco's own stack, which goes wrong the
   * moment anybody else's edit lands above the caret (see `undo.ts`). Swallowed
   * even when there is nothing to undo, for the same reason. The caret goes
   * where the step happened, as Monaco's own undo puts it.
   *
   * A click or an arrow key ends the step being typed, as it does in Monaco.
   */
  const undoThrough = (editor: monaco.editor.IStandaloneCodeEditor, history: SharedUndo): monaco.IDisposable => {
    const { KeyMod, KeyCode } = monaco;
    const keys = editor.onKeyDown((event) => {
      const step = event.equals(KeyMod.CtrlCmd | KeyCode.KeyZ)
        ? "undo"
        : event.equals(KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyZ) || event.equals(KeyMod.CtrlCmd | KeyCode.KeyY)
          ? "redo"
          : undefined;
      if (step === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      if (editor.getOption(monaco.editor.EditorOption.readOnly)) return;
      const at = step === "undo" ? history.undo() : history.redo();
      const model = editor.getModel();
      if (at === undefined || !model) return;
      const position = model.getPositionAt(at);
      editor.setPosition(position);
      editor.revealPositionInCenterIfOutsideViewport(position);
    });
    const moves = editor.onDidChangeCursorPosition((event) => {
      if (event.reason === monaco.editor.CursorChangeReason.Explicit) history.stopCapturing();
    });
    return { dispose: () => (keys.dispose(), moves.dispose()) };
  };

  /**
   * The first attach brings the workspace's services up, and a second begun
   * before it finishes brings them up again — which throws, leaving that
   * editor unattached. Only the first has to be alone; making every attach
   * wait its turn would leave a long notebook opening one cell at a time.
   */
  let first: Promise<unknown> | undefined;

  /** Read from the page rather than remembered, so that a second copy of this
   *  module — a dev server's reload, say — cannot answer differently. */
  const servicesAreUp = () =>
    getMonacoEnvironmentEnhanced()?.vscodeApiInitialised === true;

  const afterTheFirst = <T,>(attach: () => Promise<T>): Promise<T> => {
    if (first !== undefined) return first.then(attach);
    const attachment = attach();
    first = attachment.catch(() => {});
    return attachment;
  };

  /**
   * MONACO HAS ONE MODEL PER PATH, whoever asks for it, and gives it the text
   * of the last to open it. So an editor left at a path its file has gone from
   * is an editor on somebody else's file: `main.py` renamed `old.py`, and a new
   * `main.py` opened, emptied `old.py` through its binding and then typed the
   * new file into it. Every editor's path is held here, and one opening at a
   * path waits for an editor that is still leaving it.
   */
  type Holding = { file: Attachable; path?: string };
  const holdings = new Set<Holding>();
  const claimPath = async (holding: Holding): Promise<string> => {
    for (;;) {
      const { path } = holding.file;
      holding.path = path;
      const isBeingLeft = [...holdings].some((other) => other.path === path && other.file.path !== path);
      if (!isBeingLeft) return path;
      await new Promise((wake) => setTimeout(wake, 20));
    }
  };

  /**
   * The grammar that colors Python arrives with an extension the editor
   * itself brings up. A model created before it registers is never tokenized
   * again on its own — left alone, the first keystroke in a cell is what
   * colors that cell and no other.
   *
   * Setting a model's language resets its tokenization, and setting it to the
   * language it already has does nothing at all, hence the round trip.
   */
  const attachEditor = async (
    target: HTMLElement,
    file: Attachable,
    onEditor?: OnEditor,
    readOnly = false,
    onCreate?: (editor: monaco.editor.IStandaloneCodeEditor, follow: () => void) => void,
  ) => {
    const holding: Holding = { file };
    holdings.add(holding);
    const codeContent = await prepare(await claimPath(holding), file.source);

    const wrapper = new MonacoEditorLanguageClientWrapper();

    await wrapper.initAndStart({
      $type: "extended",
      vscodeApiConfig: { vscodeApiInitPerformExternally: servicesAreUp() },
      htmlContainer: target,
      editorAppConfig: {
        useDiffEditor: false,
        monacoWorkerFactory: configureDefaultWorkerFactory,
        codeResources: { modified: codeContent },
        editorOptions: {
          /**
           * An embedded editor sits inside something that clips, and a hover
           * is routinely taller than the editor it belongs to. Fixed widgets
           * are laid out against the viewport instead, which only the editor
           * that builds them can be told — the option is read once, when the
           * view is constructed.
           */
          fixedOverflowWidgets: true,
          /**
           * READ-ONLY FROM THE START, not only once this resolves. The effect
           * that follows `file.readonly` waits on this whole function, and
           * `analyze` below can take seconds on a busy machine -- for all of
           * which the editor is on screen and taking keystrokes into a file
           * that was never meant to be written.
           */
          readOnly,
          ...languageFeatureOptions(languageFeatures.enabled),
        },
      },
    });

    const editor = wrapper.getEditor();
    if (!editor) throw new Error("Editor not found");

    /**
     * Handed out BEFORE the analysis below, which can take seconds on a busy
     * machine, and in the same task the editor was made in, so no keystroke
     * can land in between.
     *
     * `onEditor` first. It is how the person's edits are watched (`UserEdits`),
     * and watching is what marks a file as typed in and stores it. Handed out
     * after analysis, it missed the first second or so of every first editor
     * on a page: typing then reached the room through the binding, ran, and
     * was never stored, so the server kept the old text; typed before the room
     * was joined, it was not even carried into the room.
     *
     * Then whoever follows `readonly`, which must be able to reach the editor
     * the moment it is on screen -- or a file opened locked stays locked for
     * as long as analysis takes, after it was opened. That also binds it.
     */
    const watcher = onEditor?.(editor);

    // Only Python is analyzed: the language server is basedpyright, and
    // starting it for a C++ or text file costs a worker of ~75 MB for nothing.
    const isPython = () => /\.pyi?$/i.test(file.path);

    /**
     * RENAMED OR MOVED, the editor goes with its file rather than being made
     * again. Made again it lost whatever was typed while it was, and then the
     * keyboard: somebody whose file another person moved went on typing at
     * nothing.
     *
     * Off the old path at once, onto a model that is nobody's, since the next
     * file to have that path may open the next moment; and onto the new path
     * when there is a model for it. What it says and where the caret is are
     * carried across each time, and what is typed in between is in the file as
     * ever.
     */
    let isDisposed = false;
    let parked: monaco.editor.ITextModel | undefined;
    const settle = async () => {
      while (!isDisposed && parked !== undefined) {
        const path = await claimPath(holding);
        const { uri } = await prepare(path, file.source);
        if (isDisposed || file.path !== path) continue;
        await wrapper.updateCodeResources({ modified: { text: editor.getValue(), uri } });
        if (file.path !== path) park();
        else {
          parked.dispose();
          parked = undefined;
          if (isPython()) void analyze(path);
        }
      }
    };
    const park = () => {
      const model = editor.getModel();
      if (!model || model === parked) return;
      const left = parked;
      parked = monaco.editor.createModel(model.getValue(), model.getLanguageId());
      editor.setModel(parked);
      holding.path = undefined;
      left?.dispose();
    };
    let settling: Promise<void> | undefined;
    const follow = () => {
      if (holding.path === file.path) return;
      park();
      settling ??= settle().finally(() => (settling = undefined));
    };
    let carried: { text: string; view: monaco.editor.ICodeEditorViewState | null };
    const carry = [
      editor.onWillChangeModel(() => (carried = { text: editor.getValue(), view: editor.saveViewState() })),
      editor.onDidChangeModel(() => {
        if (editor.getValue() !== carried.text) editor.setValue(carried.text);
        if (carried.view) editor.restoreViewState(carried.view);
      }),
    ];

    onCreate?.(editor, follow);

    markServicesStarted();
    if (isPython()) await analyze(file.path);

    file.source = editor.getValue();
    workspace.navigation.revealPendingTarget(relative(file.path), editor);

    // An import typed into the file has to be delivered like the ones it was
    // opened with; a short wait keeps this off every keystroke.
    let reanalyze: ReturnType<typeof setTimeout> | undefined;
    const disposables = [
      watcher,
      ...carry,
      editor.onDidChangeModelContent(() => {
        file.source = editor.getValue();
        clearTimeout(reanalyze);
        if (isPython()) reanalyze = setTimeout(() => void analyze(file.path, editor.getValue()), 500);
      }),
    ];

    const dispose = () => {
      isDisposed = true;
      clearTimeout(reanalyze);
      disposables.forEach((disposable) => disposable?.dispose());
      wrapper.dispose();
      parked?.dispose();
      holdings.delete(holding);
    };

    return { editor, dispose };
  };

  export type Props = {
    /** The file to show. See `Editor.Model`. */
    file: EditableFile;
    /** Font size in pixels. Default 14. */
    size?: number;
    /** Refuse typing even if `file.readonly` is false. */
    readonlyOverride?: boolean;
    /**
     * Handed the editor the moment it exists: before it is bound to
     * `file.sourceSync`, and before anybody can type in it.
     */
    onEditor?: OnEditor;
    /**
     * Handed the Y.Text binding each time one is made; what it returns runs
     * when that binding goes.
     */
    onBinding?: (binding: EditorBinding) => void | (() => void);
  };
</script>

<script lang="ts">
  import type Self from "./Editor.svelte";
  import type { Test, Widen } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./Editor.harness";

  let {
    file,
    onEditor,
    onBinding,
    readonlyOverride = false,
    size = 14,
  }: Props = $props();

  let container = $state<HTMLElement>();
  let current = $state<ReturnType<typeof attachEditor>>();
  /** The editor as soon as it exists -- see `onCreate` in `attachEditor`. */
  let editorInstance = $state.raw<monaco.editor.IStandaloneCodeEditor>();
  /** The model it is on, which is another after a rename or a move. */
  let model = $state.raw<monaco.editor.ITextModel | null>();
  /** Has it follow its file to the path the file has now. */
  let follow = $state.raw<() => void>();

  $effect(() => {
    if (!container) return;
    const child = document.createElement("div");
    child.style.width = "100%";
    child.style.height = "100%";
    container.appendChild(child);
    const handle = untrack(() =>
      afterTheFirst(() =>
        attachEditor(child, file, onEditor, readonlyOverride || file.readonly, (editor, followFile) => {
          editorInstance = editor;
          model = editor.getModel();
          follow = followFile;
          editor.onDidChangeModel(() => (model = editor.getModel()));
        }),
      ),
    );
    current = handle;
    return () => {
      editorInstance = model = follow = undefined;
      handle.then(({ dispose }) => dispose());
      container?.removeChild(child);
    };
  });

  $effect(() => {
    const { path: _ } = file;
    follow?.();
  });

  $effect(() => {
    const { readonly } = file;
    const readOnly = readonlyOverride || readonly;
    if (editorInstance) editorInstance.updateOptions({ readOnly });
    /**
     * READ AGAIN WHEN IT LANDS, not captured now: this waits on the whole
     * attach, and a value captured here can be overtaken -- a file locked
     * before its editor existed, then unlocked, would otherwise be locked
     * again by this when the attach finally finishes.
     */ else
      current?.then(({ editor }) =>
        editor.updateOptions({ readOnly: untrack(() => readonlyOverride || file.readonly) }),
      );
  });

  $effect(() => {
    const fontSize = size;
    current?.then(({ editor }) => editor.updateOptions({ fontSize }));
  });

  $effect(() => {
    const options = languageFeatureOptions(languageFeatures.enabled);
    current?.then(({ editor }) => editor.updateOptions(options));
  });

  /**
   * BOUND AS SOON AS THE EDITOR EXISTS, not once it is fully set up.
   *
   * Setting up waits on the language server (`analyze`), which on a page
   * where this is the first editor is seconds -- and for all of them the
   * editor was on screen and editable, and not bound. Whatever was typed then
   * was shown, never reached the document, and was overwritten the moment
   * the binding arrived and made the model say what the document says: a
   * person's typing, taken back in front of them. The whiteboard's text,
   * opened beside the board and edited straight away, found it.
   */
  $effect(() => {
    const { sourceSync } = file;
    const editor = editorInstance;
    if (!sourceSync || !editor || !model) return;
    /**
     * Only by someone who may write: stripping is a write to a document that
     * may be somebody else's, and a read-only viewer has no business making
     * one. A viewer of a file that still has carriage returns can still see
     * it drift until somebody who may write opens it.
     */
    if (!untrack(() => readonlyOverride || file.readonly)) stripCarriageReturns(sourceSync);
    const binding = new EditorBinding(sourceSync, model, new Set([editor]));
    model.setEOL(monaco.editor.EndOfLineSequence.LF);
    const history = new SharedUndo(sourceSync, binding);
    const keys = undoThrough(editor, history);
    file.syncBinding = binding;
    file.syncUndo = history;
    return () => {
      file.syncUndo = undefined;
      file.syncBinding = undefined;
      keys.dispose();
      history.destroy();
      binding.destroy();
    };
  });

  $effect(() => {
    if (file.syncBinding && onBinding) return onBinding(file.syncBinding);
  });

  /**
   * OTHER PEOPLE'S CARETS, and this person's sent to them, while the editor
   * is on the shared text and its room reaches anybody (`presence.ts`).
   *
   * Made again for a new awareness, which every reconnect brings, and for a
   * new name; the binding is left as it is. Somebody who may only read is
   * drawn too, where their caret is: they are in the file as much as anyone.
   */
  $effect(() => {
    const { sourceSync, presence } = file;
    const awareness = presence?.awareness;
    const name = presence?.name ?? "";
    const editor = editorInstance;
    if (!sourceSync || !awareness || !editor || !model) return;
    const presenceDisplay = untrack(() => showPresence(editor, sourceSync, awareness, name));
    return () => presenceDisplay.dispose();
  });
</script>

<div style:width="100%" style:height="100%" bind:this={container}></div>

<!--
  TESTS, on a page only: monaco cannot be loaded under jsdom, so Vitest leaves
  this component out (`vite.config.ts`) and `npm run report` runs these in
  Chromium.
-->

<!--
  An editor whose shared text is already there is watched BEFORE it is bound,
  and a keystroke made the first moment the editor can be seen is the
  person's, on its way to everybody: watched late, it went into the shared
  text through the binding and was never stored.
-->
{#snippet watchedBeforeItIsBound(
  EditorView: typeof Self,
  pocket: { host: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.createSharedFile("watched-at-once.py")}
  <div bind:this={pocket.host} style="height: 200px; width: 100%">
    <EditorView file={fixture.file} onEditor={fixture.onEditor} onBinding={fixture.onBinding} />
  </div>
  {test(async ({ expect, note }) => {
    const editor = await h.editorIn(pocket.host);
    editor.setPosition({ lineNumber: 1, column: 1 });
    editor.trigger("keyboard", "type", { text: "x" });
    await h.until(() => fixture.events.length === 2);
    note(`${fixture.events.join(", then ")}; edits seen: ${fixture.edits.length}`);

    expect(fixture.events).toEqual(["editor", "binding"]);
    expect(fixture.text.toString()).toBe("xprint('hi')\n");
    expect(fixture.edits.map(({ did, insertedText, shared }) => ({ did, insertedText, shared }))).toEqual([
      { did: "typed", insertedText: "x", shared: true },
    ]);
  })}
{/snippet}

<!--
  A file renamed by somebody else under somebody's typing, back, and again,
  with its room open and before it has one: every character is in the file, in order, and the
  keyboard and the caret are in the editor that took over.
-->
{#snippet typingGoesOnAcrossARename(
  EditorView: typeof Self,
  pocket: { shared: HTMLElement; alone: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const { shared, alone } = h.toBeRenamed}
  <div bind:this={pocket.shared} style="height: 120px; width: 100%">
    <EditorView file={shared.file} onEditor={shared.onEditor} />
  </div>
  <div bind:this={pocket.alone} style="height: 120px; width: 100%">
    <EditorView file={alone.file} onEditor={alone.onEditor} />
  </div>
  {test(async ({ expect, note }) => {
    for (const [host, { file, edits }] of [
      [pocket.shared, shared],
      [pocket.alone, alone],
    ] as const) {
      const before = await h.editorIn(host);
      before.focus();
      const letters = "abcdefghijklmnopqrstuvwxyz".repeat(4);
      const isTyped = h.typeAtWhateverHasFocus(letters);
      await h.sleep(300);
      const { name } = file;
      for (const step of [`after-${name}`, name, `after-${name}`]) {
        file.name = step;
        await h.sleep(30);
      }
      await isTyped;
      const showing = () => h.editorsIn(host).map((editor) => editor.getModel()?.uri.path.includes("after-"));
      await h.until(() => showing().length === 1 && showing()[0] === true);
      const after = await h.editorIn(host);
      note(`${after.getModel()?.uri.path} says ${after.getValue().length} of ${letters.length} characters`);

      expect(after.getValue()).toBe(letters);
      expect(after.hasTextFocus()).toBe(true);
      expect(after.getPosition()?.column).toBe(letters.length + 1);
      expect(edits.map(({ insertedText }) => insertedText).join("")).toBe(letters);
    }
  })}
{/snippet}

<!--
  `main.py` is renamed `old.py` while it is open, and a new `main.py` is opened
  and typed in: each file says what was typed in it, and nothing of the other.
-->
{#snippet aNewFileUnderAnOldName(
  EditorView: typeof Self,
  pocket: { renamed: HTMLElement; made: HTMLElement; isMade: Widen<false> },
  h: typeof harness,
  test: Test,
)}
  {@const { renamed, made } = h.sameNameTwice}
  <div bind:this={pocket.renamed} style="height: 120px; width: 100%">
    <EditorView file={renamed.file} onEditor={renamed.onEditor} />
  </div>
  {#if pocket.isMade}
    <div bind:this={pocket.made} style="height: 120px; width: 100%">
      <EditorView file={made.file} onEditor={made.onEditor} />
    </div>
  {/if}
  {test(async ({ expect, note }) => {
    await h.editorIn(pocket.renamed);
    await h.until(() => renamed.events.length === 1);
    renamed.file.name = "old-name.py";
    pocket.isMade = true;
    await h.until(() => pocket.made !== undefined);
    const editor = await h.editorIn(pocket.made);
    await h.until(() => made.file.syncBinding !== undefined);
    editor.trigger("keyboard", "type", { text: "new" });
    await h.sleep(500);
    note(`renamed: ${JSON.stringify(renamed.text.toString())}; made: ${JSON.stringify(made.text.toString())}`);

    expect(renamed.text.toString()).toBe("work that matters\n");
    expect(made.text.toString()).toBe("new");
  })}
{/snippet}

<!--
  Two people in one file: Ada's selection is drawn in Ben's editor, shaded in
  her color, with her caret at its end and her name by it, by the editor
  itself rather than by any stand-in. Ben gave no name, so Ada sees his caret
  alone. When Ada's editor goes, so does all of it.
-->
{#snippet twoPeopleSeeEachOther(
  EditorView: typeof Self,
  pocket: { ada: HTMLElement; ben: HTMLElement; adaOpen: Widen<true> },
  h: typeof harness,
  test: Test,
)}
  {@const both = h.twoPeople()}
  {#if pocket.adaOpen}
    <div bind:this={pocket.ada} style="height: 120px; width: 100%">
      <EditorView file={both.ada.file} />
    </div>
  {/if}
  <div bind:this={pocket.ben} style="height: 120px; width: 100%">
    <EditorView file={both.ben.file} />
  </div>
  {test(async ({ expect, note, capture }) => {
    const ada = await h.editorIn(pocket.ada);
    await h.editorIn(pocket.ben);
    ada.setSelection({ startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 13 });
    const countDrawn = (host: HTMLElement, what: string) => host.querySelectorAll(what).length;
    await h.until(() => countDrawn(pocket.ben, ".remote-caret") === 1 && countDrawn(pocket.ben, ".remote-name") === 1);
    await h.until(() => countDrawn(pocket.ada, ".remote-caret") === 1);
    await capture?.(pocket.ben);
    const name = pocket.ben.querySelector<HTMLElement>(".remote-name")!;
    const caret = pocket.ben.querySelector<HTMLElement>(".remote-caret")!;
    note(`Ben sees "${name.textContent}" in ${getComputedStyle(name).backgroundColor}; a caret ${getComputedStyle(caret).borderLeftWidth} wide`);

    expect(name.textContent).toBe("Ada");
    expect(getComputedStyle(name).backgroundColor).toBe("rgb(25, 113, 194)");
    expect(getComputedStyle(caret).borderLeftColor).toBe("rgb(25, 113, 194)");
    expect(countDrawn(pocket.ben, ".remote-selection")).toBe(1);
    expect(countDrawn(pocket.ada, ".remote-name")).toBe(0);

    pocket.adaOpen = false;
    await h.until(() => countDrawn(pocket.ben, ".remote-caret") === 0);
    expect(countDrawn(pocket.ben, ".remote-name")).toBe(0);
    expect(countDrawn(pocket.ben, ".remote-selection")).toBe(0);
  })}
{/snippet}

<!--
  Two people typing at one spot, the end of the file, a letter each in turn:
  each line comes out whole, not one letter of hers and one of his. Then Ada
  types over a word she selected, while Ben has typed at both its edges: only
  the word goes.
-->
{#snippet twoPeopleTypeAtOneSpot(
  EditorView: typeof Self,
  pocket: { ada: HTMLElement; ben: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const both = h.twoPeople("start\n")}
  <div bind:this={pocket.ada} style="height: 160px; width: 100%">
    <EditorView file={both.ada.file} />
  </div>
  <div bind:this={pocket.ben} style="height: 160px; width: 100%">
    <EditorView file={both.ben.file} />
  </div>
  {test(async ({ expect, note, capture }) => {
    const [ada, ben] = [await h.editorIn(pocket.ada), await h.editorIn(pocket.ben)];
    await h.until(() => both.ada.file.syncBinding !== undefined && both.ben.file.syncBinding !== undefined);
    const type = (editor: typeof ada, text: string) => editor.trigger("keyboard", "type", { text });
    for (const editor of [ada, ben]) editor.setPosition({ lineNumber: 2, column: 1 });
    const [hers, his] = ["total = 1\n", "count = 2\n"];
    for (let at = 0; at < hers.length; at++) {
      type(ada, hers[at]);
      type(ben, his[at]);
    }
    const written = both.ada.text.toString();
    note(JSON.stringify(written));
    await capture?.(pocket.ada);
    expect(both.ben.text.toString()).toBe(written);
    expect(written.trimEnd().split("\n").sort()).toEqual(["count = 2", "start", "total = 1"]);

    ada.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 6 });
    ben.setPosition({ lineNumber: 1, column: 6 });
    type(ben, "!");
    ben.setPosition({ lineNumber: 1, column: 1 });
    type(ben, "#");
    type(ada, "begin");
    note(JSON.stringify(both.ben.text.toString()));
    expect(both.ben.text.toString().split("\n")[0]).toBe("#begin!");
  })}
{/snippet}

<!--
  A package the kernel installs has its types in the editor: numpy, imported
  the way a student does, resolves -- no "could not be resolved" -- and is
  known well enough that assigning an array to an `int` is an error, and
  `np.lin` completes to `linspace`. (Hovering `linspace` shows the docstring
  its stub leaves out, from the source kept beside it.) Fetches numpy's wheel from Pyodide's
  index, as the kernel does: see `language/packages.ts`.
-->
{#snippet packagesHaveTypes(
  EditorView: typeof Self,
  pocket: { host: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.importingNumpy("uses_numpy.py", "import numpy as np\n\ntotal: int = np.linspace(0, 1, 5)\nnp.lin")}
  <div bind:this={pocket.host} style="height: 260px; width: 100%">
    <EditorView file={fixture.file} />
  </div>
  {test(async ({ expect, note, capture }) => {
    const editor = await h.editorIn(pocket.host);
    const problems = () => h.problemsIn(editor);
    await h.until(() => problems().some((message) => message.includes("ndarray")), 90_000);
    note(problems().join("; "));
    expect(problems().some((message) => message.includes("could not be resolved"))).toBe(false);

    editor.focus();
    editor.setPosition({ lineNumber: 4, column: 7 });
    editor.trigger("keyboard", "editor.action.triggerSuggest", {});
    const suggested = () => [...pocket.host.querySelectorAll(".suggest-widget .monaco-list-row")].map((row) => row.textContent ?? "");
    await h.until(() => suggested().some((label) => label.includes("linspace")), 30_000);
    await capture?.(pocket.host);
    note(`suggested: ${suggested().slice(0, 5).join(", ")}`);
  })}
{/snippet}
