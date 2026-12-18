<!--
  @component
  Connects this tool to an LMS over LTI 1.3. Shows the addresses an LMS
  registers the tool with; registers, changes and removes LMS platforms; and
  connects each course launched from to a course here.

  **Calls** `GET /admin/lti`, `GET /admin/course/list`, `POST /admin/lti/platform`,
  `DELETE /admin/lti/platform` and `POST /admin/lti/context`.
  **For** platform admins only (`PLATFORM_ONLY` in `offered.ts`).
-->
<script lang="ts" module>
  import { request } from "$lib/api";
  import type {
    ConnectContext,
    LtiOverview,
    LtiPlatformEntry,
  } from "$lib/client";

  /** What the panel asks the server. A test hands in its own. */
  export type Api = {
    overview(): Promise<LtiOverview>;
    courses(): Promise<{ id: string; name: string }[]>;
    save(entry: LtiPlatformEntry): Promise<LtiPlatformEntry>;
    remove(id: string): Promise<unknown>;
    connect(change: ConnectContext): Promise<unknown>;
  };

  /** The routes, sending a null as the client does: left out. */
  export const server: Api = {
    overview: () => request("adminLti"),
    courses: async () => (await request("coursesList")).courses,
    save: ({ id, ...entry }) =>
      request("adminLtiPlatformSave", "body", id ? { ...entry, id } : entry),
    remove: (id) => request("adminLtiPlatformDelete", "query", { id }),
    connect: ({ id, course_id }) =>
      request("adminLtiContextConnect", "body", course_id ? { id, course_id } : { id }),
  };

  /** A refusal, said: the server's `detail`, a sentence or each field's complaint. */
  export const refusalText = (error: unknown): string => {
    const detail = (error as { body?: { detail?: unknown } } | null)?.body?.detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail))
      return detail
        .map(({ loc, msg }: { loc?: unknown[]; msg?: string }) =>
          [loc?.slice(1).join("."), msg].filter(Boolean).join(": "),
        )
        .join("; ");
    return error instanceof Error ? error.message : String(error);
  };
</script>

<script lang="ts">
  import { getAddHistory } from "..";
  import type Self from "./LtiSetup.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./LtiSetup.harness";

  let {
    /** Where the panel's requests go: {@link server} unless a test hands in its own. */
    api = server,
  }: { api?: Api } = $props();

  const addHistory = getAddHistory();

  type Draft = Omit<LtiPlatformEntry, "deployments" | "id"> & {
    id: string | null;
    deployments: string;
  };

  const blank = (): Draft => ({
    id: null,
    name: "",
    issuer: "",
    client_id: "",
    auth_url: "",
    jwks_url: "",
    deployments: "",
    trust_email: false,
  });

  let overview = $state<LtiOverview>();
  let courses = $state<{ id: string; name: string }[]>([]);
  let failure = $state<string>();
  let busy = $state(false);
  let draft = $state<Draft>(blank());
  /** The platform whose Remove was pressed once, awaiting the second press. */
  let pendingRemoveId = $state<string | null>(null);
  /** Each course-in-a-platform's chosen course here; "" for none. */
  let choices = $state<Record<string, string>>({});

  const load = async () => {
    try {
      const [answer, here] = await Promise.all([api.overview(), api.courses()]);
      overview = answer;
      courses = here;
      choices = Object.fromEntries(answer.contexts.map((c) => [c.id, c.course_id ?? ""]));
    } catch (error) {
      failure = refusalText(error);
    }
  };
  // svelte-ignore state_referenced_locally
  load(); // `api` is fixed for the panel's life.

  /** One change: said in the history, then everything read again. */
  const act = async (title: string, run: () => Promise<unknown>) => {
    busy = true;
    failure = undefined;
    try {
      const answer = await run();
      addHistory?.(title, answer ?? "done");
      await load();
      return true;
    } catch (error) {
      failure = refusalText(error);
      return false;
    } finally {
      busy = false;
    }
  };

  const save = async (event: SubmitEvent) => {
    event.preventDefault();
    const { id, deployments, ...fields } = draft;
    const entry: LtiPlatformEntry = {
      ...fields,
      id,
      deployments: deployments
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    };
    const title = `LTI -- ${id ? "change" : "register"} ${entry.name}`;
    if (await act(title, () => api.save(entry))) draft = blank();
  };

  const change = (platform: LtiPlatformEntry) => {
    pendingRemoveId = null;
    draft = {
      ...platform,
      id: platform.id ?? null,
      deployments: platform.deployments.join("\n"),
      trust_email: platform.trust_email ?? false,
    };
  };

  const remove = async (platform: LtiPlatformEntry) => {
    pendingRemoveId = null;
    if (!platform.id) return;
    const id = platform.id;
    if (await act(`LTI -- remove ${platform.name}`, () => api.remove(id)))
      if (draft.id === id) draft = blank();
  };

  const connect = (contextId: string, title: string) => {
    const course_id = choices[contextId] || null;
    return act(`LTI -- ${course_id ? "connect" : "disconnect"} ${title}`, () =>
      api.connect({ id: contextId, course_id }),
    );
  };

  const courseName = (id: string | null) =>
    id ? (courses.find((c) => c.id === id)?.name ?? id) : undefined;

  const when = (iso: string) => new Date(iso).toLocaleString();
</script>

<div class="flex flex-col gap-6 p-4 text-sm" data-lti-setup>
  {#if failure}
    <div role="alert" class="alert alert-error">{failure}</div>
  {/if}

  {#if !overview}
    {#if !failure}<span class="loading loading-ring"></span>{/if}
  {:else}
    <section class="flex flex-col gap-2">
      <h3 class="text-base font-semibold">This tool, as an LMS registers it</h3>
      <p>
        Add an LTI 1.3 tool in the LMS with these addresses. Then register the
        LMS below, with the issuer, client ID, deployment ID and its two URLs
        that it gives back.
      </p>
      <dl class="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        <dt>Login (OIDC initiation) URL</dt>
        <dd><code data-tool="login">{overview.tool.login_url}</code></dd>
        <dt>Launch (redirect) URL</dt>
        <dd><code data-tool="launch">{overview.tool.launch_url}</code></dd>
        <dt>Public keyset (JWKS) URL</dt>
        <dd><code data-tool="jwks">{overview.tool.jwks_url}</code></dd>
      </dl>
    </section>

    <section class="flex flex-col gap-2">
      <h3 class="text-base font-semibold">Platforms</h3>
      {#if overview.platforms.length === 0}
        <p>None registered yet.</p>
      {:else}
        <table class="table table-sm">
          <thead>
            <tr>
              <th>Name</th>
              <th>Issuer</th>
              <th>Client ID</th>
              <th>Deployments</th>
              <th>Matches emails</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {#each overview.platforms as platform (platform.id)}
              <tr data-platform={platform.name}>
                <td>{platform.name}</td>
                <td>{platform.issuer}</td>
                <td>{platform.client_id}</td>
                <td>{platform.deployments.join(", ")}</td>
                <td>{platform.trust_email ? "yes" : "no"}</td>
                <td class="flex gap-1">
                  <button class="btn btn-xs" disabled={busy} onclick={() => change(platform)}>
                    Change
                  </button>
                  {#if pendingRemoveId === platform.id}
                    <button
                      class="btn btn-xs btn-error"
                      disabled={busy}
                      onclick={() => remove(platform)}
                    >
                      Remove: its launches stop
                    </button>
                    <button class="btn btn-xs" onclick={() => (pendingRemoveId = null)}>Keep</button>
                  {:else}
                    <button
                      class="btn btn-xs"
                      disabled={busy}
                      onclick={() => (pendingRemoveId = platform.id ?? null)}
                    >
                      Remove
                    </button>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}

      <form class="flex flex-col gap-2 max-w-xl" onsubmit={save} data-platform-form>
        <h4 class="font-semibold">
          {draft.id ? `Change ${overview.platforms.find((p) => p.id === draft.id)?.name ?? ""}` : "Register a platform"}
        </h4>
        <label class="flex flex-col gap-1">
          Name, as people here will see it
          <input class="input input-sm input-bordered" name="name" required bind:value={draft.name} />
        </label>
        <label class="flex flex-col gap-1">
          Issuer
          <input class="input input-sm input-bordered" name="issuer" required placeholder="https://lms.example.edu" bind:value={draft.issuer} />
        </label>
        <label class="flex flex-col gap-1">
          Client ID
          <input class="input input-sm input-bordered" name="client_id" required bind:value={draft.client_id} />
        </label>
        <label class="flex flex-col gap-1">
          Authentication request URL
          <input class="input input-sm input-bordered" name="auth_url" type="url" required bind:value={draft.auth_url} />
        </label>
        <label class="flex flex-col gap-1">
          Public keyset (JWKS) URL
          <input class="input input-sm input-bordered" name="jwks_url" type="url" required bind:value={draft.jwks_url} />
        </label>
        <label class="flex flex-col gap-1">
          Deployment IDs, one to a line
          <textarea class="textarea textarea-bordered textarea-sm" name="deployments" rows="2" required bind:value={draft.deployments}></textarea>
        </label>
        <label class="flex gap-2 items-start">
          <input type="checkbox" class="checkbox checkbox-sm" name="trust_email" bind:checked={draft.trust_email} />
          <span>
            Trust this LMS with emails: name new accounts by the email it sends,
            and sign people in to the account here that has their email. Only
            for an LMS that checks its people's emails: whoever it says has an
            email gets that account. Never an administrator's. Off, new accounts
            get a made-up address, and someone whose email already has an
            account is turned away.
          </span>
        </label>
        <div class="flex gap-2">
          <button class="btn btn-sm btn-primary" type="submit" disabled={busy}>
            {draft.id ? "Save changes" : "Register"}
          </button>
          {#if draft.id}
            <button class="btn btn-sm" type="button" onclick={() => (draft = blank())}>Cancel</button>
          {/if}
        </div>
      </form>
    </section>

    <section class="flex flex-col gap-2">
      <h3 class="text-base font-semibold">Courses launched from</h3>
      <p>
        A course in a platform appears here once someone launches from it.
        Connect it to a course here, and whoever launches from it is enrolled
        in that course. Until then, a launch signs them in and says the course
        isn't connected.
      </p>
      {#if overview.contexts.length === 0}
        <p>None yet.</p>
      {:else}
        <table class="table table-sm">
          <thead>
            <tr>
              <th>Platform</th>
              <th>Course there</th>
              <th>Last launch</th>
              <th>Course here</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {#each overview.contexts as context (context.id)}
              {@const title = context.title ?? context.label ?? context.context_id}
              <tr data-context={context.context_id}>
                <td>{context.platform}</td>
                <td>
                  {title}{#if context.label && context.label !== title}&nbsp;({context.label}){/if}
                  <div class="opacity-60">
                    {context.context_id}{#if (overview.platforms.find((p) => p.id === context.platform_id)?.deployments.length ?? 0) > 1}, in
                      {context.deployment_id}{/if}
                  </div>
                </td>
                <td>{when(context.last_launch_at)}</td>
                <td>
                  <select class="select select-sm select-bordered" aria-label="Course here for {title}" bind:value={choices[context.id]}>
                    <option value="">Not connected</option>
                    {#each courses as course (course.id)}
                      <option value={course.id}>{course.name}</option>
                    {/each}
                  </select>
                  {#if context.course_id}
                    <div class="opacity-60">now: {courseName(context.course_id)}</div>
                  {/if}
                </td>
                <td>
                  <button
                    class="btn btn-xs btn-primary"
                    disabled={busy || (choices[context.id] ?? "") === (context.course_id ?? "")}
                    onclick={() => connect(context.id, title)}
                  >
                    {choices[context.id] ? "Connect" : "Disconnect"}
                  </button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>
  {/if}
</div>

<!-- TESTS, against a server in memory (see `LtiSetup.harness.ts`). -->

<!-- Registering: the form's fields, deployments one to a line, sent as the route takes them. -->
{#snippet registers(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake()}
  <Panel api={fake.api} />
  {test(async ({ expect, user }) => {
    await h.sleep(10);
    const root = document.querySelector("[data-lti-setup]") as HTMLElement;
    expect(root.querySelector('[data-tool="login"]')?.textContent).toBe(h.tool.login_url);
    expect(root.textContent).toContain("None registered yet.");

    const form = root.querySelector("[data-platform-form]") as HTMLFormElement;
    const field = (name: string) => form.querySelector(`[name="${name}"]`) as HTMLInputElement;
    await user.type(field("name"), "Example LMS");
    await user.type(field("issuer"), "https://lms.example.edu");
    await user.type(field("client_id"), "client-1");
    await user.type(field("auth_url"), "https://lms.example.edu/auth");
    await user.type(field("jwks_url"), "https://lms.example.edu/jwks");
    await user.type(field("deployments"), "deployment-1{Enter}  {Enter}deployment-2 ");
    await user.click(form.querySelector('button[type="submit"]')!);
    await h.sleep(10);

    expect(fake.calls).toEqual([
      [
        "save",
        {
          id: null,
          name: "Example LMS",
          issuer: "https://lms.example.edu",
          client_id: "client-1",
          auth_url: "https://lms.example.edu/auth",
          jwks_url: "https://lms.example.edu/jwks",
          deployments: ["deployment-1", "deployment-2"],
          trust_email: false,
        },
      ],
    ]);
    const row = root.querySelector('[data-platform="Example LMS"]');
    expect(row?.textContent).toContain("deployment-1, deployment-2");
    expect(field("name").value).toBe("");
  })}
{/snippet}

<!-- Changing fills the form with the platform; a refusal is said and the form kept. -->
{#snippet changesAndSaysRefusals(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake({ platforms: [h.platform()] }, (call) =>
    call[0] === "save" && call[1].client_id === "taken"
      ? { body: { detail: "Another platform has this issuer and client ID." } }
      : undefined,
  )}
  <Panel api={fake.api} />
  {test(async ({ expect, user }) => {
    await h.sleep(10);
    const root = document.querySelector("[data-lti-setup]") as HTMLElement;
    const button = (text: string) =>
      [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
    await user.click(button("Change"));
    const form = root.querySelector("[data-platform-form]") as HTMLFormElement;
    const field = (name: string) => form.querySelector(`[name="${name}"]`) as HTMLInputElement;
    expect(field("issuer").value).toBe("https://lms.example.edu");
    expect(field("deployments").value).toBe("deployment-1");

    await user.click(field("trust_email"));
    await user.clear(field("client_id"));
    await user.type(field("client_id"), "taken");
    await user.click(button("Save changes"));
    await h.sleep(10);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(
      "Another platform has this issuer and client ID.",
    );
    expect(field("client_id").value).toBe("taken");

    await user.clear(field("client_id"));
    await user.type(field("client_id"), "client-1");
    await user.click(button("Save changes"));
    await h.sleep(10);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(fake.calls.at(-1)).toEqual(["save", { ...h.platform(), trust_email: true }]);
    expect(root.querySelector('[data-platform="Example LMS"]')?.textContent).toContain("yes");
  })}
{/snippet}

<!-- Removing takes a second press, and Keep backs out. -->
{#snippet removesOnTheSecondPress(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake({ platforms: [h.platform()] })}
  <Panel api={fake.api} />
  {test(async ({ expect, user }) => {
    await h.sleep(10);
    const root = document.querySelector("[data-lti-setup]") as HTMLElement;
    const button = (text: string) =>
      [...root.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(text))!;
    await user.click(button("Remove"));
    await user.click(button("Keep"));
    expect(fake.calls).toEqual([]);
    await user.click(button("Remove"));
    await user.click(button("Remove: its launches stop"));
    await h.sleep(10);
    expect(fake.calls).toEqual([["remove", "P1"]]);
    expect(root.textContent).toContain("None registered yet.");
  })}
{/snippet}

<!-- A course launched from is connected to a course here, and disconnected. -->
{#snippet connectsACourse(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake({ platforms: [h.platform()], contexts: [h.context()] })}
  <Panel api={fake.api} />
  {test(async ({ expect, user }) => {
    await h.sleep(10);
    const row = () => document.querySelector('[data-context="course-101"]') as HTMLElement;
    const act = () => row().querySelector("button") as HTMLButtonElement;
    expect(row().textContent).toContain("Intro to Programming");
    expect(row().textContent).toContain("(CS101)");
    expect(act().disabled).toBe(true);

    await user.selectOptions(row().querySelector("select")!, "K2");
    expect(act().disabled).toBe(false);
    await user.click(act());
    await h.sleep(10);
    expect(fake.calls).toEqual([["connect", { id: "C1", course_id: "K2" }]]);
    expect(row().textContent).toContain("now: Programming, Fall");

    await user.selectOptions(row().querySelector("select")!, "");
    expect(act().textContent?.trim()).toBe("Disconnect");
    await user.click(act());
    await h.sleep(10);
    expect(fake.calls.at(-1)).toEqual(["connect", { id: "C1", course_id: null }]);
    expect(row().textContent).not.toContain("now:");
  })}
{/snippet}
