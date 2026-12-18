<!--
  @component
  Issues, lists and revokes the tokens AI agents sign in with at
  `POST /login/agent`. A token is shown once, when issued, and is never put in
  the History. Revoking takes a second press.

  **Calls** `GET /admin/agent/tokens`, `POST /admin/agent/token` and
  `POST /admin/agent/token/revoke`.
  **For** platform admins only (`PLATFORM_ONLY` in `offered.ts`).
-->
<script lang="ts" module>
  import { request } from "$lib/api";
  import type {
    AgentTokenEntry,
    AgentTokens,
    IssueAgentToken,
    IssuedAgentToken,
  } from "$lib/client";

  /** What the panel asks the server. A test hands in its own. */
  export type Api = {
    list(): Promise<AgentTokens>;
    issue(request: IssueAgentToken): Promise<IssuedAgentToken>;
    revoke(id: string): Promise<AgentTokenEntry>;
  };

  /** The admin routes behind {@link Api}: what the panel asks unless handed another. */
  export const server: Api = {
    list: () => request("adminAgentTokens"),
    issue: (body) => request("adminAgentTokenIssue", "body", body),
    revoke: (id) => request("adminAgentTokenRevoke", "body", { id }),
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

  /** Where a token stands at `at` (now, unless given): revoked wins over expired. */
  export const standing = (token: AgentTokenEntry, at = Date.now()) =>
    token.revoked_at ? "revoked" : Date.parse(token.expires_at) <= at ? "expired" : "active";
</script>

<script lang="ts">
  import { getAddHistory } from "..";
  import type Self from "./AgentTokens.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./AgentTokens.harness";

  let {
    /** Where the panel's requests go: {@link server} unless a test hands in its own. */
    api = server,
  }: { api?: Api } = $props();

  const addHistory = getAddHistory();

  let tokenList = $state<AgentTokens>();
  let failure = $state<string>();
  let busy = $state(false);
  let name = $state("");
  let days = $state(30);
  /** The token just issued: shown here once, until dismissed. */
  let issuedToken = $state<IssuedAgentToken>();
  /** The token whose Revoke was pressed once, awaiting the second press. */
  let pendingRevokeId = $state<string | null>(null);

  const load = async () => {
    try {
      tokenList = await api.list();
    } catch (error) {
      failure = refusalText(error);
    }
  };
  // svelte-ignore state_referenced_locally
  load(); // `api` is fixed for the panel's life.

  const issue = async (event: SubmitEvent) => {
    event.preventDefault();
    busy = true;
    failure = undefined;
    try {
      const answer = await api.issue({ name: name.trim(), days });
      // The history keeps the token's name, never the token
      // (`keepsTheTokenOutOfTheHistory`).
      addHistory?.(`Agent token -- issue ${answer.entry.name}`, answer.entry);
      issuedToken = answer;
      name = "";
      await load();
    } catch (error) {
      failure = refusalText(error);
    } finally {
      busy = false;
    }
  };

  const revoke = async (token: AgentTokenEntry) => {
    pendingRevokeId = null;
    busy = true;
    failure = undefined;
    try {
      const answer = await api.revoke(token.id);
      addHistory?.(`Agent token -- revoke ${token.name}`, answer);
      await load();
    } catch (error) {
      failure = refusalText(error);
    } finally {
      busy = false;
    }
  };

  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");
</script>

<div class="flex flex-col gap-6 p-4 text-sm" data-agent-tokens>
  {#if failure}
    <div role="alert" class="alert alert-error">{failure}</div>
  {/if}

  {#if !tokenList}
    {#if !failure}<span class="loading loading-ring"></span>{/if}
  {:else}
    <section class="flex flex-col gap-2">
      <h3 class="text-base font-semibold">Tokens AI agents sign in with</h3>
      {#if !tokenList.enabled}
        <p class="alert alert-warning" data-off>
          Agents can't sign in on this server: it needs <code>AGENT_LOGIN=1</code>
          in its settings. Tokens issued now will work once it has it.
        </p>
      {/if}
      <p>
        An agent signs in at <code>POST /login/agent</code> with a token, and
        the email of the account to act as, each in a header of its own. It
        can be anybody who has an account here, an admin included; which
        emails an agent may use is for whatever holds its real values to
        decide. A token is shown once, when it is issued.
      </p>
    </section>

    {#if issuedToken}
      <section class="flex flex-col gap-2 alert alert-info" data-issued>
        <p>
          <strong>{issuedToken.entry.name}</strong>: copy it now. It won't be shown
          again; if it's lost, revoke it and issue another.
        </p>
        <code class="break-all select-all" data-token-value>{issuedToken.token}</code>
        <div>
          <button class="btn btn-xs" type="button" onclick={() => (issuedToken = undefined)}>Done</button>
        </div>
      </section>
    {/if}

    <form class="flex flex-col gap-2 max-w-xl" onsubmit={issue} data-issue-form>
      <h4 class="font-semibold">Issue a token</h4>
      <label class="flex flex-col gap-1">
        Name: what it's for, or who holds it (the log names it by this)
        <input class="input input-sm input-bordered" name="name" required maxlength="100" bind:value={name} />
      </label>
      <label class="flex flex-col gap-1">
        Lasts, in days (at most 365)
        <input class="input input-sm input-bordered w-32" name="days" type="number" min="1" max="365" required bind:value={days} />
      </label>
      <div>
        <button class="btn btn-sm btn-primary" type="submit" disabled={busy}>Issue</button>
      </div>
    </form>

    <section class="flex flex-col gap-2">
      <h3 class="text-base font-semibold">Issued</h3>
      {#if tokenList.tokens.length === 0}
        <p>None yet.</p>
      {:else}
        <table class="table table-sm">
          <thead>
            <tr>
              <th>Name</th>
              <th>Issued by</th>
              <th>Issued</th>
              <th>Runs out</th>
              <th>Last used</th>
              <th>Now</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {#each tokenList.tokens as token (token.id)}
              {@const now = standing(token)}
              <tr data-token={token.name} data-standing={now}>
                <td>{token.name}</td>
                <td>{token.issued_by}</td>
                <td>{when(token.created_at)}</td>
                <td>{when(token.expires_at)}</td>
                <td>{when(token.last_used_at)}</td>
                <td>{now === "revoked" ? `revoked ${when(token.revoked_at)}` : now}</td>
                <td class="flex gap-1">
                  {#if now === "active"}
                    {#if pendingRevokeId === token.id}
                      <button class="btn btn-xs btn-error" disabled={busy} onclick={() => revoke(token)}>
                        Revoke: it stops signing in
                      </button>
                      <button class="btn btn-xs" onclick={() => (pendingRevokeId = null)}>Keep</button>
                    {:else}
                      <button class="btn btn-xs" disabled={busy} onclick={() => (pendingRevokeId = token.id)}>
                        Revoke
                      </button>
                    {/if}
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>
  {/if}
</div>

<!-- TESTS, against a server in memory (see `AgentTokens.harness.ts`). -->

<!-- Issuing: the name and days sent, the token shown once until Done, and listed. -->
{#snippet issuesAndShowsOnce(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake()}
  <Panel api={fake.api} />
  {test(async ({ expect, user }) => {
    await h.sleep(10);
    const root = document.querySelector("[data-agent-tokens]") as HTMLElement;
    expect(root.querySelector("[data-off]")).toBeNull();
    expect(root.textContent).toContain("None yet.");

    const form = root.querySelector("[data-issue-form]") as HTMLFormElement;
    const field = (name: string) => form.querySelector(`[name="${name}"]`) as HTMLInputElement;
    expect(field("days").value).toBe("30");
    await user.type(field("name"), "  nightly checks ");
    await user.clear(field("days"));
    await user.type(field("days"), "7");
    await user.click(form.querySelector('button[type="submit"]')!);
    await h.sleep(10);

    expect(fake.calls).toEqual([["issue", { name: "nightly checks", days: 7 }]]);
    expect(root.querySelector("[data-token-value]")?.textContent).toBe(h.TOKEN);
    expect(field("name").value).toBe("");
    const row = root.querySelector('[data-token="nightly checks"]') as HTMLElement;
    expect(row.dataset.standing).toBe("active");
    expect(row.textContent).toContain("never");
    expect(row.textContent).not.toContain(h.TOKEN);

    await user.click([...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Done")!);
    expect(root.querySelector("[data-issued]")).toBeNull();
    expect(root.textContent).not.toContain(h.TOKEN);
  })}
{/snippet}

<!-- Off, the panel says how to turn it on, and issuing still works. -->
{#snippet saysWhenOff(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake({ enabled: false })}
  <Panel api={fake.api} />
  {test(async ({ expect, user }) => {
    await h.sleep(10);
    const root = document.querySelector("[data-agent-tokens]") as HTMLElement;
    expect(root.querySelector("[data-off]")?.textContent).toContain("AGENT_LOGIN=1");
    const form = root.querySelector("[data-issue-form]") as HTMLFormElement;
    await user.type(form.querySelector('[name="name"]')!, "ready for later");
    await user.click(form.querySelector('button[type="submit"]')!);
    await h.sleep(10);
    expect(fake.calls).toEqual([["issue", { name: "ready for later", days: 30 }]]);
  })}
{/snippet}

<!-- Each token says where it stands; only an active one can be revoked. -->
{#snippet saysWhereEachStands(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake({
    tokens: [
      h.entry({ id: "T3", name: "in use", last_used_at: h.inDays(-0.5) }),
      h.entry({ id: "T2", name: "ran out", expires_at: h.inDays(-1) }),
      h.entry({ id: "T1", name: "stopped", revoked_at: h.inDays(-2) }),
    ],
  })}
  <Panel api={fake.api} />
  {test(async ({ expect }) => {
    await h.sleep(10);
    const row = (name: string) => document.querySelector(`[data-token="${name}"]`) as HTMLElement;
    expect(row("in use").dataset.standing).toBe("active");
    expect(row("in use").textContent).not.toContain("never");
    expect(row("ran out").dataset.standing).toBe("expired");
    expect(row("stopped").dataset.standing).toBe("revoked");
    expect(row("stopped").textContent).toContain("revoked ");
    expect(row("in use").querySelector("button")?.textContent?.trim()).toBe("Revoke");
    expect(row("ran out").querySelector("button")).toBeNull();
    expect(row("stopped").querySelector("button")).toBeNull();
  })}
{/snippet}

<!-- Revoking takes a second press, and Keep backs out. -->
{#snippet revokesOnTheSecondPress(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake({ tokens: [h.entry()] })}
  <Panel api={fake.api} />
  {test(async ({ expect, user }) => {
    await h.sleep(10);
    const root = document.querySelector("[data-agent-tokens]") as HTMLElement;
    const button = (text: string) =>
      [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
    await user.click(button("Revoke"));
    await user.click(button("Keep"));
    expect(fake.calls).toEqual([]);
    await user.click(button("Revoke"));
    await user.click(button("Revoke: it stops signing in"));
    await h.sleep(10);
    expect(fake.calls).toEqual([["revoke", "T1"]]);
    expect((root.querySelector('[data-token="nightly checks"]') as HTMLElement).dataset.standing).toBe("revoked");
  })}
{/snippet}

<!-- A refusal is said, and the form keeps what was typed. -->
{#snippet saysRefusals(Panel: typeof Self, h: typeof harness, test: Test)}
  {@const fake = h.fake({}, () => ({
    body: { detail: [{ loc: ["body", "days"], msg: "Input should be less than or equal to 365" }] },
  }))}
  <Panel api={fake.api} />
  {test(async ({ expect, user }) => {
    await h.sleep(10);
    const root = document.querySelector("[data-agent-tokens]") as HTMLElement;
    const form = root.querySelector("[data-issue-form]") as HTMLFormElement;
    await user.type(form.querySelector('[name="name"]')!, "too long");
    await user.click(form.querySelector('button[type="submit"]')!);
    await h.sleep(10);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(
      "days: Input should be less than or equal to 365",
    );
    expect((form.querySelector('[name="name"]') as HTMLInputElement).value).toBe("too long");
    expect(root.querySelector("[data-issued]")).toBeNull();
  })}
{/snippet}

<!-- The history gets what was done, and never the token: the admin page keeps it in localStorage. -->
{#snippet keepsTheTokenOutOfTheHistory(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const page = h.withHistory(Panel, h.fake().api);
    try {
      await h.sleep(10);
      const form = page.root.querySelector("[data-issue-form]") as HTMLFormElement;
      await user.type(form.querySelector('[name="name"]')!, "nightly checks");
      await user.click(form.querySelector('button[type="submit"]')!);
      await h.sleep(10);
      expect(page.root.querySelector("[data-token-value]")?.textContent).toBe(h.TOKEN);

      const button = (text: string) =>
        [...page.root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
      await user.click(button("Revoke"));
      await user.click(button("Revoke: it stops signing in"));
      await h.sleep(10);

      const keptLines = page.readHistory();
      expect(keptLines).toContain("Agent token -- issue nightly checks");
      expect(keptLines).toContain("Agent token -- revoke nightly checks");
      expect(keptLines).not.toContain(h.TOKEN);
      expect(keptLines).not.toContain("wsfs_agent_");
      expect(page.root.querySelector("#jsontree")?.textContent).not.toContain(h.TOKEN);
    } finally {
      page.cleanUp();
    }
  })}
{/snippet}
