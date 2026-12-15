<!--
  @component
  A searchable list of the admin panels this person is offered, and the one
  chosen, mounted below it.

  The first choice comes from the address (`?panel=CreateCourse`). A panel
  named there that this person is not offered is not shown. Each panel is
  mounted with `addHistory` in its context, where `getAddHistory()` finds it.
-->
<script lang="ts">
  import { mount, unmount, untrack, type Component } from "svelte";
  import {
    addHistory as addHistoryContext,
    type AddHistory,
    addHistoryContextKey,
  } from ".";
  import GetCourses from "./panels/GetCourses.svelte";
  import CreateCourseEvent from "./panels/CreateCourseEvent.svelte";
  import CourseEventSlug from "./panels/CourseEventSlug.svelte";
  import CreateCourse from "./panels/CreateCourse.svelte";
  import AssociateCourseEventToCourseEvent from "./panels/AssociateCourseEventToCourseEvent.svelte";
  import CourseConnectionGraph from "./panels/CourseConnectionGraph.svelte";
  import GetCourseEventAssociations from "./panels/GetCourseEventAssociations.svelte";
  import CreateUser from "./panels/CreateUser.svelte";
  import EnrollUser from "./panels/EnrollUser.svelte";
  import EncodeDecode from "./panels/EncodeDecode.svelte";
  import BatchCreateEnrollUsers from "./panels/BatchCreateEnrollUsers.svelte";
  import UpdateWorkspaceConfig from "./panels/UpdateWorkspaceConfig.svelte";
  import { page } from "$app/state";
  import CourseEventBlock from "./panels/CourseEventBlock.svelte";
  import UpdateCourseEventDescription from "./panels/UpdateCourseEventDescription.svelte";
  import UpdateCourseEventDetails from "./panels/UpdateCourseEventDetails.svelte";
  import BatchCourseEventBlock from "./panels/BatchCourseEventBlock.svelte";
  import StarterFiles from "./panels/StarterFiles.svelte";
  import CourseEventSetup from "./panels/CourseEventSetup.svelte";
  import CloneCourseEvent from "./panels/CloneCourseEvent.svelte";
  import AgentTokens from "./panels/AgentTokens.svelte";
  import SearchSelect from "./panels/utils/SearchSelect.svelte";
  import { offered } from "./offered";
  import LtiSetup from "./panels/LtiSetup.svelte";

  const components: Record<string, Component<any, any, string>> = {
    CourseEventSetup,
    AssociateCourseEventToCourseEvent,
    CourseConnectionGraph,
    BatchCreateEnrollUsers,
    CourseEventBlock,
    BatchCourseEventBlock,
    CourseEventSlug,
    CreateCourse,
    CreateCourseEvent,
    CloneCourseEvent,
    CreateUser,
    EncodeDecode,
    EnrollUser,
    GetCourseEventAssociations,
    GetCourses,
    UpdateCourseEventDescription,
    UpdateCourseEventDetails,
    UpdateWorkspaceConfig,
    StarterFiles,
    AgentTokens,
    LtiSetup,
  };

  interface Props {
    /** Where each panel reports what it did: the History pane. */
    addHistory: AddHistory;
    /** Every panel; otherwise only the course and activity ones (`offered.ts`). */
    platformAdmin: boolean;
  }

  let { addHistory, platformAdmin }: Props = $props();

  const names = $derived(offered(Object.keys(components), platformAdmin));

  addHistoryContext.value = addHistory;

  let container = $state<HTMLElement>();

  let selected: string | null = $state(page.url.searchParams.get("panel"));

  /** A panel named in the address but not offered is not shown. */
  const shown = (name: string | null): name is string =>
    name !== null && names.includes(name) && name in components;

  let previousSelected: string | null = null;

  let current: ReturnType<typeof mount> | null = null;

  $effect(() => {
    if (shown(selected) && container && previousSelected != selected) {
      if (current) unmount(current);
      current = mount(components[selected], {
        target: container,
        context: new Map([[addHistoryContextKey, addHistory]]),
      });
      previousSelected = selected;
    }
  });
</script>

<div class="h-full w-full flex flex-col font-normal">
  <div class="p-4">
    <SearchSelect
      value={selected ?? ""}
      onchange={(key) => (selected = key)}
      placeholder="Search panels"
      label="Panel"
      options={names.map((key) => ({ value: key, label: key }))}
    />
  </div>
  <div bind:this={container} class="flex-grow"></div>
</div>
