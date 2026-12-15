<script lang="ts">
  import { request } from "$lib/api";
  import SearchSelect from "./SearchSelect.svelte";

  interface Props {
    courseID: string;
    courseEventID: string;
  }

  let { courseID, courseEventID = $bindable() }: Props = $props();

  let promise = $derived(
    courseID
      ? request("courseEventsForCourse", "query", {
          courseIdStr: courseID,
        })
      : undefined
  );
</script>

{#if promise}
  {#await promise then events}
    <SearchSelect
      bind:value={courseEventID}
      placeholder="Search course events"
      label="Course event"
      options={events.map((event) => ({ value: event.id, label: event.name }))}
    />
  {/await}
{/if}
