<!--
  @component
  The body of the activity's and the course's settings panels: their own
  files, framed (`FilesFrame`), with `settings.json` opened first, and beside
  them what the tutor is told about teaching (`InstructionPreview`), asked
  again whenever the files have changed and settled.

  Side by side where the panel is wide enough, one above the other where it
  is not; the frame keeps a height of its own either way.
-->
<script lang="ts">
  import type { Framed } from "$lib/embedded";
  import FilesFrame from "./FilesFrame.svelte";
  import InstructionPreview from "./InstructionPreview.svelte";

  interface Props {
    /** Whose files. */
    framed: Framed;
    /** What the frame is called, to a screen reader. */
    title: string;
  }

  let { framed, title }: Props = $props();

  let preview = $state<InstructionPreview>();
</script>

<div class="@container">
  <div class="flex flex-col gap-3 @4xl:flex-row">
    <div class="h-[72vh] min-h-96 min-w-0 @4xl:flex-1">
      <FilesFrame {framed} {title} onchanged={() => preview?.refresh()} />
    </div>
    <aside class="@4xl:h-[72vh] @4xl:min-h-96 @4xl:w-80 @4xl:shrink-0 @4xl:overflow-y-auto">
      <InstructionPreview
        bind:this={preview}
        activityID={framed.files === "activity" ? framed.activity : undefined}
        courseID={framed.files === "course" ? framed.course : undefined}
      />
    </aside>
  </div>
</div>
