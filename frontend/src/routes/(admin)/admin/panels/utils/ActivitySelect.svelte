<!--
  @component
  Picks one of a course's activities, by name (`GET /admin/for_course`). Shows
  nothing until `courseID` is set, and asks again whenever it changes. Its
  accessible name is "Activity".
-->
<script lang="ts">
  import { request } from "$lib/api";
  import SearchSelect from "./SearchSelect.svelte";

  interface Props {
    /** The course whose activities are offered; "" offers none. */
    courseID: string;
    /** The encoded id of the activity chosen; bindable. */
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
  {#await promise then activities}
    <SearchSelect
      bind:value={activityID}
      placeholder="Search activities"
      label="Activity"
      options={activities.map((activity) => ({ value: activity.id, label: activity.name }))}
    />
  {/await}
{/if}
