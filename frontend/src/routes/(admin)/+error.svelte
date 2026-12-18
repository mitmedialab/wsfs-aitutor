<script lang="ts">
  import { page } from "$app/state";
  import { NAME } from "$lib/name";
</script>

<!--
  @component
  What `/admin` and `/login` show when loading them fails, instead of
  SvelteKit's bare status line.

  A 403 is the usual one: somebody signed in whom the admin page has nothing
  for (`admin/+page.ts`). They are told who it is for and how to become one,
  and given the way to their courses.
-->
<main class="bg-base-200 flex min-h-screen items-center justify-center p-4">
  <div class="bg-base-100 rounded-box w-full max-w-md space-y-4 p-6 shadow-md" data-region="error" data-status={page.status}>
    {#if page.status === 403}
      <h1 class="text-xl font-semibold">Course admin is for course staff</h1>
      <p class="text-base-content/80 text-sm">
        It is for platform admins, and for the assistants and instructors of a course. If you
        should be one, ask a platform admin of {NAME} to enroll you in your course with that role.
      </p>
    {:else}
      <h1 class="text-xl font-semibold">This page couldn't be opened</h1>
      <p class="text-base-content/80 text-sm">
        {page.error?.message ?? "Something went wrong."} ({page.status})
      </p>
    {/if}
    <nav class="flex gap-2" aria-label="Where to go">
      <a class="btn btn-primary btn-sm" href="/app/">Your courses</a>
      <a class="btn btn-ghost btn-sm" href="/">Home</a>
    </nav>
  </div>
</main>
