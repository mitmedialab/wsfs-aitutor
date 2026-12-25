<!--
  @component
  Text to read, colored as the editor colors it: one text, or two compared
  side by side (one above the other's lines where there is no room), with
  the lines both share folded away. For looking at a file's old versions.

  It is on nothing: the text is no file's, so nobody else sees it open, the
  language server is not told of it, and nothing here can change a file.
  Loads Monaco, so import it when it is needed.

  ```svelte
  <TextView path="main.py" {text} />
  <TextView path="main.py" older={before} text={after} />
  ```
-->
<script lang="ts">
  import * as monaco from "monaco-editor";
  import { startServices } from "./services";

  type Props = {
    /** Whose text it is: its extension decides the coloring. */
    path: string;
    /** The text; compared, the newer one, on the right. */
    text: string;
    /** The text to compare it with, on the left. Absent, `text` is shown alone. */
    older?: string;
    /** Font size in pixels. Default 13. */
    size?: number;
  };

  let { path, text, older, size = 13 }: Props = $props();

  let host: HTMLDivElement;
  let areServicesUp = $state(false);
  void startServices().then(() => (areServicesUp = true));

  const isCompared = $derived(older !== undefined);

  /** A model at an address of its own: Monaco has one per address, and the file's is its editor's. */
  const modelOf = (content: string) =>
    monaco.editor.createModel(
      content,
      undefined,
      monaco.Uri.from({ scheme: "version", path: `/${crypto.randomUUID()}/${path}` }),
    );

  let view = $state.raw<{ show: (text: string, older: string | undefined) => void }>();

  $effect(() => {
    if (!areServicesUp) return;
    const options = {
      readOnly: true,
      automaticLayout: true,
      fontSize: size,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      hover: { enabled: false },
      occurrencesHighlight: "off",
      renderLineHighlight: "none",
    } as const;
    const newer = modelOf("");
    if (!isCompared) {
      const editor = monaco.editor.create(host, { ...options, wordWrap: "on", model: newer });
      view = { show: (now) => newer.getValue() !== now && newer.setValue(now) };
      return () => {
        view = undefined;
        editor.dispose();
        newer.dispose();
      };
    }
    const before = modelOf("");
    const editor = monaco.editor.createDiffEditor(host, {
      ...options,
      originalEditable: false,
      renderSideBySideInlineBreakpoint: 640,
      hideUnchangedRegions: { enabled: true },
      renderOverviewRuler: false,
    });
    editor.setModel({ original: before, modified: newer });
    view = {
      show: (now, old = "") => {
        if (before.getValue() !== old) before.setValue(old);
        if (newer.getValue() !== now) newer.setValue(now);
      },
    };
    return () => {
      view = undefined;
      editor.dispose();
      before.dispose();
      newer.dispose();
    };
  });

  $effect(() => view?.show(text, older));
</script>

<div class="h-full w-full" data-region="text-view" bind:this={host}></div>
