<script lang="ts">
    import { request } from "$lib/api";
    import SearchSelect from "./SearchSelect.svelte";

    interface Props {
        courseID: string;
    }

    let { courseID = $bindable() }: Props = $props();
</script>

{#await request("coursesList")}
    <center>
        <span class="loading loading-ring w-1/2"></span>
    </center>
{:then {courses }}
    <SearchSelect
        bind:value={courseID}
        placeholder="Search courses"
        label="Course"
        options={courses.map((course) => ({ value: course.id, label: course.name }))}
    />
{/await}
