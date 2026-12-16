<script lang="ts">
    import { request } from "$lib/api";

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
    <select class="select select-bordered" bind:value={courseID}>
        {#each courses as course}
            <option value={course.id}>{course.name}</option>
        {/each}
    </select>
{/await}
