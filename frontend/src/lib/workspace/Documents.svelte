<!--
  @component
  The documents: the dock in the middle of the workspace, where each open
  file has a tab. Its tabs maximize on a double-click, and an empty dock
  says where files come from. `Workspace.svelte` draws it as a grid panel;
  what fills it is `tabs.ts`.

  ```svelte
  <Documents components={{ file: FileView }} {maximization} onready={(api) => ...} />
  ```
-->
<script lang="ts">
  import {
    type AuxiliaryDockPanelProps,
    DefaultDockTab,
    DockView,
    type ViewAPI,
  } from "../dockview";
  import FileText from "@lucide/svelte/icons/file-text";
  import { appearance } from "./appearance.svelte";
  import type FileView from "./FileView.svelte";
  import type { Maximization } from "./maximized.svelte";

  type Components = { file: typeof FileView };

  let {
    components,
    maximization,
    onready,
  }: {
    /** What draws each tab: a `FileView`. */
    components: Components;
    /** What a double-click on a tab toggles. */
    maximization: Maximization;
    /** Handed the dock's api once it is up. */
    onready: (api: ViewAPI<"dock", Components>) => void;
  } = $props();
</script>

<!--
  The dock's own tab, with one gesture added.

  DOUBLE-CLICK TO MAXIMIZE is what every editor a student has used already
  does, so it is the one worth having even though nothing on screen advertises
  it -- the file's toolbar carries the button that does advertise it, and the
  two drive the same object. Wrapping the library's tab rather than writing
  one keeps the close button, the title that follows a rename, and the drag
  behavior that makes two files sit side by side.
-->
{#snippet fileTab(props: AuxiliaryDockPanelProps["tab"])}
  <DefaultDockTab {...props} ondblclick={maximization.toggle} />
{/snippet}

{#snippet nothingOpen()}
  <div
    class="bg-background text-muted-foreground grid h-full w-full place-items-center gap-2 text-sm"
    data-region="nothing-open"
  >
    <div class="flex flex-col items-center gap-2">
      <FileText class="size-6" />
      Open a file from the explorer.
    </div>
  </div>
{/snippet}

<div class="h-full min-h-0 w-full min-w-0" data-region="documents">
  <DockView
    theme={appearance.theme}
    {components}
    defaultTab={{ snippet: fileTab }}
    watermark={{ snippet: nothingOpen }}
    onReady={({ api }) => onready(api)}
  />
</div>
