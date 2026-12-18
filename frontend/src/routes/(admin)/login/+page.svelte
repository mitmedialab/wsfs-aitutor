<!--
  @component
  The sign-in page, at `/login/?route=<base64 path>`.

  What it offers comes from one request, `GET /login/providers`:

  - **One button per sign-in provider** this deployment has credentials for.
    Each one is a full page load to `/login/<provider>`, which brings the
    person back to `route`.
  - **In development only** (`development` in that answer), signing in as
    anybody, with no password: one link per seeded person, and a field for
    any other email. Both are plain page loads of `GET /dev/session`, which
    sets the same cookie a real sign-in sets and goes on to `route`.
  - **Neither:** a line saying nothing is set up, and where to read how.

  The last email typed is remembered in `localStorage` (`dev-email`).
-->
<script lang="ts">
  import { base64Decode, base64Encode, request } from "$lib/api";
  import type { Data } from "./+page";

  interface Props {
    data: Data;
  }

  let { data }: Props = $props();

  const { route } = data;

  /**
   * Where a sign-in that names nowhere to go lands: the person's courses,
   * which is what somebody who has just signed in came for.
   */
  const COURSES = "/app/";

  /** Where `/dev/session` sends the browser once signed in: a local path. */
  const destination = (() => {
    try {
      const decodedRoute = route ? base64Decode(route) : COURSES;
      return decodedRoute.startsWith("/") && !decodedRoute.startsWith("//") ? decodedRoute : COURSES;
    } catch {
      return COURSES;
    }
  })();

  /** The same, as a provider's `?route=` takes it. */
  const providerRoute = route ?? base64Encode(COURSES);

  const authProviders = request("authProviders");

  const devSession = (email: string) =>
    `${API_BASE}/dev/session?${new URLSearchParams({ email, route: destination })}`;

  let email = $state<string>(localStorage.getItem("dev-email") ?? "");
</script>

<div class="bg-gray-100 min-h-screen flex items-center justify-center p-4">
  <div class="w-full max-w-md p-6 bg-white rounded-lg shadow-md">
    <h1 class="text-2xl font-semibold text-center mb-6">Sign in</h1>

    {#await authProviders}
      <div class="flex justify-center"><span class="loading loading-spinner"></span></div>
    {:then { providers, development }}
      <div class="flex flex-col space-y-3">
        {#each providers as { path, label }}
          <a
            class="btn btn-outline btn-lg w-full text-xl font-semibold"
            href="{API_BASE}/login/{path}?route={providerRoute}"
            rel="external"
          >
            {label}
          </a>
        {/each}
      </div>

      {#if development}
        {#if providers.length > 0}
          <div class="divider">OR</div>
        {/if}
        <section aria-labelledby="development-sign-in" class="bg-amber-50 border border-amber-200 rounded-lg p-4">
          <h2 id="development-sign-in" class="font-semibold">Development sign-in</h2>
          <p class="text-sm text-gray-600 mb-3">
            This server runs in development, so anyone can be signed in by email alone. There is no
            password. A deployment has no such form.
          </p>

          <ul class="flex flex-col gap-1 mb-4">
            {#each development.people as person}
              <li>
                <a class="btn btn-sm btn-ghost w-full justify-start h-auto py-1" href={devSession(person.email)} rel="external">
                  <span class="flex flex-col items-start text-left">
                    <span class="font-mono">{person.email}</span>
                    <span class="text-xs font-normal text-gray-500">{person.about}</span>
                  </span>
                </a>
              </li>
            {/each}
          </ul>

          <!-- A plain GET form: the browser loads `/dev/session`, which signs
               in and redirects, so no script has to install a cookie. -->
          <form
            method="GET"
            action="{API_BASE}/dev/session"
            class="flex gap-2 items-end"
            onsubmit={() => localStorage.setItem("dev-email", email)}
          >
            <label class="form-control grow">
              <span class="label-text text-xs mb-1">Any other email</span>
              <input
                name="email"
                type="email"
                placeholder="someone@example.edu"
                class="input input-sm input-bordered w-full"
                required
                bind:value={email}
              />
            </label>
            <input type="hidden" name="route" value={destination} />
            <button type="submit" class="btn btn-sm btn-primary">Sign in</button>
          </form>
        </section>
      {:else if providers.length === 0}
        <p class="text-sm text-gray-600 text-center">
          No way to sign in is set up on this server. The README's “Signing in” section says how to
          add one.
        </p>
      {/if}
    {:catch}
      <p class="text-sm text-gray-600 text-center" role="alert">
        The server didn't answer. Try again in a moment.
      </p>
    {/await}
  </div>
</div>
