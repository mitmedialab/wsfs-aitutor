<!--
  @component
  The body of the activity's and the course's settings panels: their own
  files, framed (`FilesFrame`), with `settings.json` opened first, and beside
  them what the tutor is told about teaching (`InstructionPreview`), asked
  again whenever the files have changed and settled.

  One above the other, the frame first, unless the panel is very wide (80rem):
  the frame holds a whole workspace (the file list, the file, the tutor), and
  the settings form in it is the part that needs the room. The frame keeps a
  height of its own either way.
-->
<script lang="ts">
  import type { FramedFiles } from "$lib/embedded";
  import FilesFrame from "./FilesFrame.svelte";
  import InstructionPreview from "./InstructionPreview.svelte";

  interface Props {
    /** Whose files. */
    framedFiles: FramedFiles;
    /** What the frame is called, to a screen reader. */
    title: string;
  }

  let { framedFiles, title }: Props = $props();

  let preview = $state<InstructionPreview>();
</script>

<div class="@container">
  <div class="flex flex-col gap-3 @7xl:flex-row">
    <div class="h-[72vh] min-h-96 min-w-0 @7xl:flex-1">
      <FilesFrame {framedFiles} {title} onchange={() => preview?.refresh()} />
    </div>
    <aside class="@7xl:h-[72vh] @7xl:min-h-96 @7xl:w-80 @7xl:shrink-0 @7xl:overflow-y-auto">
      <InstructionPreview
        bind:this={preview}
        activityID={framedFiles.files === "activity" ? framedFiles.activity : undefined}
        courseID={framedFiles.files === "course" ? framedFiles.course : undefined}
      />
    </aside>
  </div>
</div>
