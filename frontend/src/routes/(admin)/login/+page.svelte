<!--
  @component
  The sign-in page, at `/login/?route=<base64 path>`.

  - **One button per sign-in provider** this deployment has credentials for
    (`GET /login/providers`). Each one is a full page load to
    `/login/<provider>`, which brings the person back to `route`.
  - **A development sign-in** below them. With "Dev Mode" ticked, the button
    asks `GET /dev/login?email=` for a refresh token, sets it as the
    `refresh_token` cookie, and goes to the decoded `route`, or to `/`. The
    password is not sent, and without "Dev Mode" the button does nothing.
    The backend only has `/dev/login` under `ENVIRONMENT=development`.

  The email typed is remembered in `localStorage` (`dev-email`).
-->
<script lang="ts">
  import { goto } from "$app/navigation";
  import { base64Decode, request } from "$lib/api";
  import type { Data } from "./+page";

  interface Props {
    data: Data;
  }

  let { data }: Props = $props();

  const { route } = data;

  // Only the providers this deployment has credentials for (none, on a fresh
  // clone: development signs in with the form below).
  const providers = request("authProviders").then(
    ({ providers }) => providers,
    () => [],
  );

  let email = $state<string>(localStorage.getItem("dev-email") ?? "");
  let password = $state<string>();
  let dev = $state<boolean>();

  const login = {
    test: async () => {
      const response = await request("devAuth", "query", {
        email: email ?? "",
      });

      document.cookie = `refresh_token=${response.refresh_token}; path=/`;
      if (route) window.location.href = base64Decode(route);
      else window.location.href = "/"
    },
  };

  $effect(() => {
    localStorage.setItem("dev-email", email ?? "");
  });
</script>

<div class="bg-gray-100 h-screen flex items-center justify-center">
  <div class="w-full max-w-md p-6 bg-white rounded-lg shadow-md">
    <div class="flex flex-col space-y-4">
      {#await providers then providers}
        {#each providers as { path, label }}
          <a
            class="btn btn-outline btn-lg w-full text-xl font-semibold"
            href="{API_BASE}/login/{path}?route={route}"
            rel="external"
          >
            {label}
          </a>
        {/each}

        {#if providers.length > 0}
          <!-- Divider -->
          <div class="divider">OR</div>
        {/if}
      {/await}

      <!-- Admin Login Form -->
      <div class="bg-gray-50 p-4 rounded-lg shadow-sm opacity-75">
        <div class="text-center text-sm text-gray-600 mb-4">
          Admin access only
        </div>

        <!-- Admin Login Form. Not submitted as a form: the button signs in
             with a request, and a submit would reload this page under it,
             sometimes before the request has answered. -->
        <form onsubmit={(event) => event.preventDefault()}>
          <div class="form-control mb-3">
            <label class="label">
              <span class="label-text text-xs">Email</span>
            </label>
            <input
              type="text"
              placeholder="Enter username"
              class="input input-sm input-bordered w-full"
              required
              bind:value={email}
            />
          </div>
          <div class="form-control mb-3">
            <label class="label">
              <span class="label-text text-xs">Password</span>
            </label>
            <input
              type="password"
              placeholder="Enter password"
              class="input input-sm input-bordered w-full"
              bind:value={password}
            />
          </div>
          <div class="flex flex-row items-center justify-center mb-3">
            <label class="cursor-pointer label">
              <input
                type="checkbox"
                class="checkbox checkbox-sm mr-2"
                bind:checked={dev}
              />
              <span class="label-text text-xs">Dev Mode</span>
            </label>
          </div>
          <button
            type="submit"
            class="btn btn-outline btn-sm w-full"
            onclick={() => {
              dev ? login.test() : void 0;
            }}
          >
            Sign in as Admin
          </button>
        </form>
      </div>
    </div>
  </div>
</div>
