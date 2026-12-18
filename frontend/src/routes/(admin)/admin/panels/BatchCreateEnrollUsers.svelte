<!--
  @component
  Makes an account for each email pasted (one to a line, with "Email Suffix"
  added after an `@` when given) and enrolls it in a course with the role
  chosen. An existing account is enrolled as it is; nobody's platform role
  changes. Ten at a time, each retried while the server is busy.

  Every address is tried, whatever happens to the others. The History gets
  each result and a closing count, and the panel shows an error naming every
  address that could not be added.

  **Calls** `POST /admin/user/create`, then `POST /admin/user/enroll`, for each.
  **For** platform admins only (`PLATFORM_ONLY` in `offered.ts`).
-->
<script lang="ts">
  import { ApiError } from "$lib/client";
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";
  import RoleSelect, { type Role } from "./utils/RoleSelect.svelte";
  import type Self from "./BatchCreateEnrollUsers.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./panel.harness";

  let course_id = $state("");
  let suffix = $state("");
  let content = $state("");
  let role: Role = $state("student");

  /**
   * How many addresses are worked on at once.
   *
   * THE SERVER SHEDS NOW, and a `Promise.all` over a pasted class list is
   * exactly the shape it sheds: two hundred emails became four hundred
   * requests fired in one tick, most of them refused with a 503 that this
   * panel then reported as "unable to add" and moved on from. Half a roster
   * enrolled, and no way to tell which half without reading the log.
   *
   * SMALL ON PURPOSE, and not tuned up to the gate's limit. That limit is
   * shared with every student using the app, and an admin importing a roster
   * has no claim on it -- a batch that takes a minute longer is free, where a
   * batch that fills the gate is an outage for a class. A handful is enough to
   * keep the round trips overlapping and far too few to crowd anybody out.
   */
  const AT_ONCE = 10;

  /**
   * How hard a refused request is tried again.
   *
   * TWO LIMITS, BECAUSE THERE ARE TWO KINDS OF NO. A 503 from the gate is not
   * a failure, it is the server saying "not now" -- so it is waited out BY THE
   * CLOCK, for as long as `PATIENCE_MS`. Counting attempts instead would tie
   * how long this perseveres to how the backoff happens to be shaped, and ten
   * attempts is about a minute: fine for a burst, useless for the kind of
   * saturation `admission.py` describes, which "stayed pinned rather than
   * drifting back down". Anything else that might be worth another go -- a 500,
   * a dropped connection -- gets `ATTEMPTS` and no more, because a fault does
   * not clear just because you keep asking.
   *
   * `FIRST_WAIT_MS` matches the `Retry-After` the gate sends. It is copied
   * rather than read, because the generated client throws an `ApiError`
   * carrying the status and body but NOT the headers -- so the number the
   * server asked for cannot be seen from here. If the server's changes, this
   * has to change with it.
   *
   * DOUBLING, WITH FULL JITTER. Everything in this batch is refused at about
   * the same moment, so a fixed delay would send the whole batch back together
   * and have it refused together -- the amplification the gate is trying to
   * avoid. Spreading each retry randomly across its window is what turns a
   * herd back into a queue.
   */
  const ATTEMPTS = 10;
  const PATIENCE_MS = 10 * 60_000;
  const FIRST_WAIT_MS = 2_000;
  const LONGEST_WAIT_MS = 20_000;

  const sleep = (ms: number) => new Promise((wake) => setTimeout(wake, ms));

  /**
   * Whether asking again could work, and is safe.
   *
   * SAFE, BECAUSE BOTH CALLS ARE `get_or_create` SERVER-SIDE. Asking twice
   * finds the row the first attempt made rather than making a second one, so
   * a retry cannot double-enroll anybody -- which is what makes it reasonable
   * to retry a failure that might have been applied (a dropped connection, a
   * proxy timeout) and not only one that certainly was not (the gate's 503,
   * refused before the handler runs).
   *
   * 4xx IS NOT RETRIED, with the exception of 429: a request the server
   * understood and rejected will be rejected identically in ten seconds, and
   * trying anyway would turn one bad row in a pasted list into a minute of
   * waiting. See the `keepsGoingPastARefusal` test.
   */
  const isWorthRetrying = (error: unknown) => {
    if (!(error instanceof ApiError)) return true;
    return error.status === 429 || error.status >= 500;
  };

  /** The server turning work away because it is full, rather than failing. */
  const isPushingBack = (error: unknown) =>
    error instanceof ApiError && (error.status === 503 || error.status === 429);

  /** One call, tried until it lands or is clearly not going to. */
  async function insist<T>(
    what: string,
    call: () => Promise<T>,
    add: AddHistory,
  ): Promise<T> {
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error) {
        const elapsedMs = Date.now() - startedAt;
        const shouldStop = isPushingBack(error)
          ? elapsedMs >= PATIENCE_MS
          : attempt >= ATTEMPTS;
        if (shouldStop || !isWorthRetrying(error)) throw error;
        const window = Math.min(
          LONGEST_WAIT_MS,
          FIRST_WAIT_MS * 2 ** (attempt - 1),
        );
        const waitMs = Math.round(Math.random() * window);
        add(
          `Retrying ${what} (attempt ${attempt + 1}/${ATTEMPTS})`,
          `${error instanceof ApiError ? `${error.status} ${error.statusText}` : error} — waiting ${waitMs}ms`,
        );
        await sleep(waitMs);
      }
    }
  }

  /** Create the user and enroll them, or say why neither happened. */
  const enroll = async (email: string, add: AddHistory) => {
    const create = await insist(
      `create ${email}`,
      // No platform role: an import makes nobody an admin, and demotes nobody.
      () => request("userCreate", "body", { email }),
      add,
    );
    if (!create?.id) throw new Error(`No id came back for ${email}`);
    add(`Create User -- ${email}`, create);

    const enroll = await insist(
      `enroll ${email}`,
      () => request("userEnroll", "body", { user_id: create.id, course_id, role }),
      add,
    );
    if (!enroll?.id) throw new Error(`No enrollment id came back for ${email}`);
    add(`Enroll User -- ${email} to ${course_id} as ${role}`, enroll);
  };

  const execute = async (add: AddHistory) => {
    const emails = content
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((email) => (suffix ? `${email}@${suffix}` : email));

    if (emails.length === 0) return add("Nothing to do", "No emails given.");

    /**
     * A SHARED QUEUE RATHER THAN FIXED SHARES. Splitting the list into
     * blocks up front would leave the other workers idle behind whichever
     * block happened to contain the addresses that needed retrying. Taking the
     * next one off a counter keeps every worker busy until the list is empty.
     */
    let next = 0;
    const failures: string[] = [];
    const workers = Array.from(
      { length: Math.min(AT_ONCE, emails.length) },
      () =>
        (async () => {
          for (let mine = next++; mine < emails.length; mine = next++) {
            const email = emails[mine];
            try {
              await enroll(email, add);
            } catch (error) {
              /**
               * Collected rather than thrown: one address that cannot be added
               * should not abandon the rest of the roster, and an operator needs
               * the list of what is missing rather than the first thing to go
               * wrong.
               */
              failures.push(email);
              add(`Unable to add ${email}`, `${error}`);
            }
          }
        })(),
    );

    await Promise.all(workers);

    add(
      `Done -- ${emails.length - failures.length}/${emails.length} enrolled`,
      failures.length === 0 ? "All succeeded." : { failed: failures },
    );

    /**
     * THROWN SO THE PANEL SAYS SO. `Executor` shows what this rejects with,
     * and a batch that quietly finished having dropped nine people is the
     * failure this whole change is about.
     */
    if (failures.length > 0)
      throw new Error(
        `${failures.length} of ${emails.length} could not be added: ${failures.join(", ")}`,
      );
  };
</script>

<Executor {execute} action="Add to course">
  <div>
    <CourseSelect bind:courseID={course_id} />
    <RoleSelect bind:role />
    <Input label="Email Suffix" bind:value={suffix} />
    <textarea
      class="textarea textarea-bordered w-full"
      placeholder="Emails, one to a line"
      bind:value={content}
    ></textarea>
  </div>
</Executor>

<!-- TESTS, against the admin routes in memory (see `panel.harness.ts`). -->

<!--
  A refused address is asked once, not retried, and the rest of the list is
  still enrolled; the panel then names what is missing. Each account is made
  with nothing but its email, so an import makes nobody a platform admin and
  demotes nobody.
-->
{#snippet keepsGoingPastARefusal(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      coursesList: () => h.COURSES,
      userCreate: ({ requestBody: { email } }) => {
        if (email === "bo@example.edu") throw h.refusal(422, "Not an email");
        return { id: `U-${email}` };
      },
      userEnroll: ({ requestBody: { user_id } }) => ({ id: `E-${user_id}` }),
    });
    const panel = h.mountPanel(Panel);
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await user.type(panel.root.querySelector("input:not([role])")!, "example.edu");
      await user.type(panel.root.querySelector("textarea")!, "ada{Enter}bo{Enter}cy");
      await user.click(panel.button("Add to course"));
      await h.sleep(50);

      expect(server.to("userCreate").map(({ args }) => args.requestBody)).toEqual([
        { email: "ada@example.edu" },
        { email: "bo@example.edu" },
        { email: "cy@example.edu" },
      ]);
      expect(server.to("userEnroll").map(({ args }) => args.requestBody)).toEqual([
        { user_id: "U-ada@example.edu", course_id: "K1", role: "student" },
        { user_id: "U-cy@example.edu", course_id: "K1", role: "student" },
      ]);
      expect(panel.history.at(-1)).toEqual({
        title: "Done -- 2/3 enrolled",
        content: { failed: ["bo@example.edu"] },
      });
      expect(panel.root.querySelector(".alert-error")?.textContent).toContain(
        "1 of 3 could not be added: bo@example.edu",
      );
    } finally {
      panel.cleanUp();
      server.restore();
    }
  })}
{/snippet}
