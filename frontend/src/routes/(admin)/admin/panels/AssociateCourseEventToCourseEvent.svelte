<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";

  let courseID = $state("");
  let target = $state("");
  let support = $state("");

  const execute = async (addHistory: AddHistory) => {
    if (!target || !support) return;
    if (target === support)
      return alert("Cannot associate the same course event to itself");

    const response = await request("courseEventAssociate", "body", {
      target,
      support,
    });

    addHistory(
      `Associate Document to Course Event -- from ${support} to ${target}`,
      response
    );
  };
</script>

<Executor {execute}>
  <div>
    <CourseSelect bind:courseID />
    <div class="flex flex-row">
      <div class="w-1/2 bg-green-300">
        <h1>From</h1>
        <CourseEventSelect {courseID} bind:courseEventID={support} />
      </div>
      <div class="w-1/2 bg-blue-300">
        <h1>To</h1>
        <CourseEventSelect {courseID} bind:courseEventID={target} />
      </div>
    </div>
  </div>
</Executor>
