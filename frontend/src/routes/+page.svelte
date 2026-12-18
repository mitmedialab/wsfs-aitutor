<script lang="ts">
  import "../app.css";
  import { NAME } from "$lib/name";
  import { displayNameOf, fetchAccount, signOut } from "$lib/account";

  const who = fetchAccount();
  let isSignOutRefused = $state(false);
</script>

<!--
  @component
  The site root, at `/`: who is signed in, and where to go from here.

  - **Signed in:** their email, "Your courses" (`/app/`, which lists them),
    "Course admin" for somebody `/admin` has something for, and "Sign out".
  - **Not signed in:** "Sign in". A sign-in that names nowhere to go comes
    back to the courses, not here (see the sign-in page).

  `data-sveltekit-reload`: each link is a full page load. The workspace must
  start with its own `app.html` start-up screen, and the sign-in page without
  this page's stylesheet in the document.
-->
<main
  class="flex h-dvh flex-col items-center justify-center gap-6 p-8 text-center"
  data-sveltekit-reload
>
  <h1 class="text-2xl font-semibold">{NAME}</h1>
  {#await who}
    <p class="text-muted-foreground text-sm" aria-live="polite">Checking who is signed in…</p>
  {:then account}
    {#if account}
      <p class="text-muted-foreground text-sm" data-region="signed-in-as">
        Signed in as <span class="text-foreground font-medium">{displayNameOf(account)}</span>
      </p>
      <nav class="flex flex-wrap justify-center gap-3" aria-label="Where to go">
        <a
          class="bg-primary text-primary-foreground rounded-md px-4 py-2 text-sm font-medium"
          href="/app/">Your courses</a
        >
        {#if account.administers}
          <a class="rounded-md border px-4 py-2 text-sm font-medium" href="/admin/">Course admin</a>
        {/if}
        <button
          type="button"
          class="hover:bg-muted rounded-md border px-4 py-2 text-sm font-medium"
          onclick={async () => (isSignOutRefused = !(await signOut()))}>Sign out</button
        >
      </nav>
      {#if isSignOutRefused}
        <p class="text-destructive text-sm" role="alert">
          Couldn't sign out. An AI agent's session can't sign out.
        </p>
      {/if}
    {:else}
      <nav class="flex gap-3" aria-label="Where to go">
        <a
          class="bg-primary text-primary-foreground rounded-md px-4 py-2 text-sm font-medium"
          href="/login/">Sign in</a
        >
      </nav>
    {/if}
  {/await}
</main>
