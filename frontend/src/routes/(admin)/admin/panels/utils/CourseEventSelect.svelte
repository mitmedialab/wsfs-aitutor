<script lang="ts">
  import { request } from "$lib/api";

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
    <select class="select select-bordered" bind:value={courseEventID}>
      {#each events as event}
        <option value={event.id}>{event.name}</option>
      {/each}
    </select>
  {/await}
{/if}
