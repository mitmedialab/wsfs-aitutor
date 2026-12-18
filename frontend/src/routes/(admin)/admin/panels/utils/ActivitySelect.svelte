<!--
  @component
  Picks one of a course's events, by name (`GET /admin/for_course`). Shows
  nothing until `courseID` is set, and asks again whenever it changes. Its
  accessible name is "Activity".
-->
<script lang="ts">
  import { request } from "$lib/api";
  import SearchSelect from "./SearchSelect.svelte";

  interface Props {
    /** The course whose events are offered; "" offers none. */
    courseID: string;
    /** The encoded id of the event chosen; bindable. */
    activityID: string;
  }

  let { courseID, activityID = $bindable() }: Props = $props();

  let promise = $derived(
    courseID
      ? request("activitiesForCourse", "query", {
          courseIdStr: courseID,
        })
      : undefined
  );
</script>

{#if promise}
  {#await promise then events}
    <SearchSelect
      bind:value={activityID}
      placeholder="Search activities"
      label="Activity"
      options={events.map((event) => ({ value: event.id, label: event.name }))}
    />
  {/await}
{/if}
