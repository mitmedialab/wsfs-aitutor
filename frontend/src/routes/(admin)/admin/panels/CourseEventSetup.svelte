<!--
  @component
  One panel for setting up a course event end to end: create it (or pick an
  existing one) and say when it opens to students (`ReleaseInput`: a date, a
  time and a time zone), then set its slug, its description -- which the
  tutor follows as the activity's instructions unless `/activity/TUTOR.md`
  says otherwise -- and its starter files. Starter files can be added
  one by one, from a folder, or from a zip. The server gives each workspace
  each starter file once, on its owner's next open; the panel says so beside
  them (see `backend/routes/workspace/starter_files.py`).

  THE SAME ENDPOINTS the single-purpose panels call, in order, so there is
  nothing new on the server. Two of them need handling here:

  - `courseEventSlugSet` refuses a slug that is taken, including by the very
    event being saved -- so an unchanged slug is skipped, not re-sent.
  - `postAdminFsStarter` REPLACES the whole set, deleting anything left out --
    so it is only called when the files actually differ from what was loaded.

  Every step is skipped when nothing changed, which makes Save safe to press
  twice and safe to press after editing only one field. See the
  `savesOnlyWhatChanged` test.

  **Calls** `GET /admin/for_course` (which carries each event's release); to
  load an event, `GET /admin/course_event/slug`, `GET /course-event/description`
  and `GET /admin/fs/starter_files`; to save, `POST /admin/course_event/create`,
  `POST /admin/course_event/release`, `POST /admin/course_event/slug`,
  `POST /admin/description` and `POST /admin/fs/starter_files`; and
  `GET /admin/release` for the release's preview.
  **For** platform admins, and a course's assistants and instructors for that course.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import { getAddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import ReleaseInput, { defaultRelease } from "./utils/ReleaseInput.svelte";
  import SearchSelect from "./utils/SearchSelect.svelte";
  import type { CourseEventEntry } from "$lib/client";
  import type Self from "./CourseEventSetup.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./panel.harness";

  const addHistory = getAddHistory();

  /** The event list's option for making a new one, rather than editing. */
  const NEW = "__new__";

  type Step = {
    label: string;
    status: "ok" | "skipped" | "error";
    detail?: string;
  };

  class StarterFile {
    path = $state("");
    content = $state("");
    metadata = $state("");
  }

  let courseID = $state("");
  let events = $state<CourseEventEntry[]>([]);
  let choice = $state(NEW);

  let name = $state("");
  /** When it opens to students: a wall clock and its zone, as the admin routes take them. */
  let release = $state(defaultRelease());
  let slug = $state("");
  let description = $state("");
  let files = $state<StarterFile[]>([]);
  /**
   * The name of the quick link written out under "Landing page", for a
   * deployment's own course list. Never sent to the server.
   */
  let label = $state("");

  /** What the server held when this event was loaded -- the baseline for "changed". */
  let loaded = $state({ slug: "", description: "", files: "[]", release: "" });

  let loading = $state(false);
  let saving = $state(false);
  let steps = $state<Step[]>([]);

  const errorText = (e: any): string =>
    e?.body?.detail
      ? typeof e.body.detail === "string"
        ? e.body.detail
        : JSON.stringify(e.body.detail)
      : (e?.message ?? String(e));

  /** A release as one string, to compare with what was loaded. */
  const releaseKey = ({ local, zone }: { local: string; zone: string }) => `${local} ${zone}`;

  const serialize = (list: StarterFile[]) =>
    JSON.stringify(
      list.map(({ path, content, metadata }) => ({ path, content, metadata }))
    );

  const refreshEvents = async () => {
    if (!courseID) return (events = []);
    const all = await request("courseEventsForCourse", "query", {
      courseIdStr: courseID,
    });
    events = [...all].sort((a, b) => a.name.localeCompare(b.name));
  };

  $effect(() => {
    void courseID;
    choice = NEW;
    reset();
    void refreshEvents();
  });

  const reset = () => {
    name = slug = description = label = "";
    release = defaultRelease();
    files = [];
    loaded = { slug: "", description: "", files: "[]", release: "" };
    steps = [];
    skipped = [];
  };

  /**
   * Everything the server has for one event. A counter guards against a slow
   * answer for the previous choice landing on top of the current one.
   */
  let generation = 0;
  const load = async (id: string) => {
    const mine = ++generation;
    loading = true;
    try {
      const [currentSlug, currentDescription, starter] = await Promise.all([
        request("courseEventSlugGet", "query", { courseEventId: id }),
        request("courseEventDescriptionGet", "query", { courseEventId: id }),
        request("getAdminFsStarter", "query", { courseEventId: id }),
      ]);
      if (mine !== generation) return;
      const entry = events.find((e) => e.id === id);
      name = entry?.name ?? "";
      release = entry ? { local: entry.release_local, zone: entry.time_zone } : defaultRelease();
      slug = currentSlug ?? "";
      description = currentDescription ?? "";
      files = Object.entries(starter).map(([path, entry]) => {
        const file = new StarterFile();
        file.path = path;
        file.content = entry.content;
        file.metadata = entry.metadata ?? "";
        return file;
      });
      loaded = { slug, description, files: serialize(files), release: releaseKey(release) };
    } catch (e) {
      if (mine === generation)
        steps = [{ label: "Load", status: "error", detail: errorText(e) }];
    } finally {
      if (mine === generation) loading = false;
    }
  };

  const choose = (value: string) => {
    choice = value;
    reset();
    if (value !== NEW) void load(value);
  };

  type InputEvent = Event & { currentTarget: HTMLInputElement };
  type Picked = { path: string; bytes: Uint8Array };

  /** What an upload left out, and why -- shown under the file list. */
  let skipped = $state<string[]>([]);

  /** Operating-system and editor clutter, never coursework. */
  const JUNK = /(^|\/)(\.DS_Store|Thumbs\.db|__MACOSX|__pycache__|\.ipynb_checkpoints)(\/|$)/;

  const strict = new TextDecoder("utf-8", { fatal: true });

  const withoutTop = (path: string) => path.slice(path.indexOf("/") + 1);

  /**
   * A zip's paths as the workspace will show them.
   *
   * ONE SHARED TOP FOLDER IS DROPPED, because zipping a folder puts the folder
   * itself at the top: `ps3.zip` holding `ps3/test.py` and `ps3/data/test.json`
   * should give `test.py` and `data/test.json`. A zip made of the folder's
   * CONTENTS has no shared top and is left alone. (A zip holding only one
   * subfolder is indistinguishable from the first case -- zip its parent.)
   */
  const relativeToRoot = (pickedFiles: Picked[]): Picked[] => {
    const tops = new Set(pickedFiles.map(({ path }) => path.split("/")[0]));
    const shared = tops.size === 1 && pickedFiles.every(({ path }) => path.includes("/"));
    return shared ? pickedFiles.map(({ path, bytes }) => ({ path: withoutTop(path), bytes })) : pickedFiles;
  };

  /** Adds or overwrites by path; text only, since starter files hold text. */
  const addPicked = (pickedFiles: Picked[]) => {
    const notes: string[] = [];
    for (const { path, bytes } of pickedFiles) {
      if (JUNK.test(path)) continue;
      let content: string;
      try {
        content = strict.decode(bytes);
      } catch {
        notes.push(`${path} (not text)`);
        continue;
      }
      const existing = files.find((f) => f.path === path);
      if (existing) existing.content = content;
      else {
        const starter = new StarterFile();
        starter.path = path;
        starter.content = content;
        files.push(starter);
      }
    }
    // Added to, not replaced: a folder and then a zip should both be accounted for.
    skipped = [...skipped, ...notes];
  };

  /**
   * Loose files keep their own names. A folder pick reports each file as
   * `webkitRelativePath`, which always starts with the picked folder's own
   * name -- dropped, so `ps3/data/test.json` lands as `data/test.json`.
   *
   * THE INPUT IS HELD BEFORE ANY AWAIT: `event.currentTarget` is cleared once
   * the event has finished dispatching, so reading it afterwards to reset the
   * picker would throw.
   */
  const addFromInput = async (event: InputEvent) => {
    const input = event.currentTarget;
    const pickedFiles = await Promise.all(
      [...(input.files ?? [])].map(async (file) => ({
        path: file.webkitRelativePath ? withoutTop(file.webkitRelativePath) : file.name,
        bytes: new Uint8Array(await file.arrayBuffer()),
      }))
    );
    input.value = "";
    addPicked(pickedFiles);
  };

  const addFromZip = async (event: InputEvent) => {
    const input = event.currentTarget;
    const archive = input.files?.[0];
    input.value = "";
    if (!archive) return;
    const { default: JSZip } = await import("jszip");
    const zip = await JSZip.loadAsync(await archive.arrayBuffer());
    const entries = Object.values(zip.files).filter((entry) => !entry.dir);
    addPicked(
      relativeToRoot(
        await Promise.all(
          entries.map(async (entry) => ({
            path: entry.name,
            bytes: await entry.async("uint8array"),
          }))
        )
      )
    );
  };

  const loadDescriptionFromDisk = async (event: InputEvent) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (file) description = await file.text();
  };

  /** Why Save would be refused, or nothing if it is good to go. */
  const problem = $derived.by(() => {
    if (!courseID) return "Pick a course.";
    if (choice === NEW && !name.trim()) return "Give the new event a name.";
    if (/\s/.test(slug.trim())) return "A slug cannot contain spaces.";
    const paths = files.map((f) => f.path.trim());
    if (paths.some((p) => !p)) return "Every starter file needs a path.";
    if (new Set(paths).size !== paths.length)
      return "Two starter files share a path.";
    return undefined;
  });

  const filesChanged = $derived(serialize(files) !== loaded.files);
  const removesAllFiles = $derived(
    filesChanged && files.length === 0 && loaded.files !== "[]"
  );

  const save = async () => {
    if (problem || saving) return;
    saving = true;
    steps = [];
    const record = (step: Step) => (steps = [...steps, step]);

    let id = choice === NEW ? undefined : choice;
    let currentSlug = loaded.slug;
    let savedDescription = loaded.description;
    let savedRelease = loaded.release;

    try {
      // 1. The event itself.
      if (!id) {
        const courseEvent = await request("courseEventCreate", "body", {
          course_id: courseID,
          name: name.trim(),
          description,
          chat_endpoint: "",
          release_local: release.local,
          time_zone: release.zone,
          // A name that already exists means the wrong option was picked, not
          // that the existing event should be quietly edited.
          error_on_duplicate: true,
        });
        id = courseEvent.id;
        currentSlug = courseEvent.slug ?? "";
        savedDescription = description;
        // As the server read it: a time the clocks skip comes back moved.
        release = { local: courseEvent.release_local, zone: courseEvent.time_zone };
        savedRelease = releaseKey(release);
        record({
          label: "Create course event",
          status: "ok",
          detail: `${name.trim()} (auto slug: ${currentSlug || "none"})`,
        });
      } else record({ label: "Create course event", status: "skipped", detail: "existing event" });

      const eventId: string = id;

      // 2. When it opens to students.
      if (releaseKey(release) !== savedRelease) {
        const answer = await request("courseEventReleaseSet", "body", {
          course_event_id: eventId,
          release_local: release.local,
          time_zone: release.zone,
        });
        release = { local: answer.release_local, zone: answer.time_zone };
        savedRelease = releaseKey(release);
        record({ label: "Set release", status: "ok", detail: `${answer.release_local} ${answer.time_zone}` });
      } else record({
          label: "Set release",
          status: "skipped",
          detail: choice === NEW ? "sent with the new event" : "unchanged",
        });

      // 3. Slug -- left blank keeps whatever the event already has.
      const trimmedSlug = slug.trim();
      if (trimmedSlug && trimmedSlug !== currentSlug) {
        await request("courseEventSlugSet", "query", {
          courseEventId: eventId,
          slug: trimmedSlug,
        });
        currentSlug = trimmedSlug;
        record({ label: "Set slug", status: "ok", detail: trimmedSlug });
      } else
        record({ label: "Set slug", status: "skipped", detail: `unchanged (${currentSlug || "none"})` });

      // 4. Description, the tutor's instructions when there is no /activity/TUTOR.md.
      if (description !== savedDescription) {
        await request("courseEventDescriptionPost", "body", {
          course_event_id: eventId,
          description,
        });
        record({
          label: "Set description",
          status: "ok",
          detail: `${description.length.toLocaleString()} characters`,
        });
      } else record({
          label: "Set description",
          status: "skipped",
          detail: choice === NEW ? "sent with the new event" : "unchanged",
        });

      // 5. Starter files, replaced as a set.
      if (filesChanged) {
        const { actions } = await request("postAdminFsStarter", "body", {
          course_event_id: eventId,
          starter_files: Object.fromEntries(
            files.map((f) => [
              f.path.trim(),
              {
                content: f.content,
                metadata: f.metadata.trim() ? f.metadata : undefined,
              },
            ])
          ),
        });
        record({ label: "Set starter files", status: "ok", detail: actions.join("; ") || "none" });
      } else record({ label: "Set starter files", status: "skipped", detail: "unchanged" });

      addHistory(`Course Event Setup -- ${name.trim()}`, steps);

      // Becomes the event being edited, so a second Save compares against
      // what was just written rather than re-creating it.
      await refreshEvents();
      choice = id!;
      slug = currentSlug;
      loaded = { slug: currentSlug, description, files: serialize(files), release: savedRelease };
    } catch (e) {
      record({ label: "Stopped", status: "error", detail: errorText(e) });
      addHistory(`Course Event Setup -- ${name.trim()} (failed)`, steps);
      // A create that succeeded before a later step failed must not be
      // re-created on retry: switch to editing it.
      if (id && choice === NEW) {
        await refreshEvents();
        choice = id;
        loaded = {
          slug: currentSlug,
          description: savedDescription,
          files: loaded.files,
          release: savedRelease,
        };
      }
    } finally {
      saving = false;
    }
  };

  const activity = $derived(slug.trim() || loaded.slug);
  const link = $derived(
    activity
      ? `${window.location.origin}/app/?activity=${encodeURIComponent(activity)}`
      : ""
  );
  const quickLink = $derived(
    activity
      ? `{ name: ${JSON.stringify(label.trim() || name.trim())}, activity: ${JSON.stringify(activity)} },`
      : ""
  );

  const copy = (text: string) => navigator.clipboard?.writeText(text);
</script>

<div class="h-full overflow-y-auto p-4 flex flex-col gap-4">
  <section class="flex flex-col gap-2">
    <h2 class="font-semibold">1. Course event</h2>
    <CourseSelect bind:courseID />
    {#if courseID}
      <SearchSelect
        value={choice}
        onchange={choose}
        placeholder="Search course events"
        options={[
          { value: NEW, label: "+ New course event" },
          ...events.map((event) => ({ value: event.id, label: event.name })),
        ]}
      />
      {#if choice === NEW}
        <label class="input input-bordered flex items-center gap-2 w-full">
          Name
          <input type="text" class="grow" bind:value={name} placeholder="e.g. Lecture 16 in class" />
        </label>
      {/if}
      <ReleaseInput bind:local={release.local} bind:zone={release.zone} />
      {#if loading}
        <span class="loading loading-spinner loading-sm"></span>
      {/if}
    {/if}
  </section>

  {#if courseID}
    <section class="flex flex-col gap-2">
      <h2 class="font-semibold">2. Slug</h2>
      <label class="input input-bordered flex items-center gap-2 w-full">
        activity=
        <input
          type="text"
          class="grow font-mono"
          bind:value={slug}
          placeholder={choice === NEW ? "blank = generated from the name" : "blank = keep current"}
        />
      </label>
    </section>

    <section class="flex flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <h2 class="font-semibold">3. Description (the tutor's instructions, unless /activity/TUTOR.md has some)</h2>
        <label class="btn btn-sm">
          Load from file
          <input type="file" accept=".md,.txt,text/*" class="hidden" onchange={loadDescriptionFromDisk} />
        </label>
      </div>
      <textarea
        class="textarea textarea-bordered w-full min-h-64 font-mono text-xs"
        bind:value={description}
      ></textarea>
      <span class="text-xs opacity-60">
        {description.length.toLocaleString()} characters{description !== loaded.description ? " · changed" : ""}
      </span>
    </section>

    <section class="flex flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <h2 class="font-semibold">4. Starter files</h2>
        <div class="flex gap-2">
          <label class="btn btn-sm">
            Add files
            <input type="file" multiple class="hidden" onchange={addFromInput} />
          </label>
          <label class="btn btn-sm">
            Add folder
            <input type="file" webkitdirectory class="hidden" onchange={addFromInput} />
          </label>
          <label class="btn btn-sm">
            Add zip
            <input type="file" accept=".zip,application/zip" class="hidden" onchange={addFromZip} />
          </label>
          <button class="btn btn-sm" onclick={() => files.push(new StarterFile())}>Add empty</button>
        </div>
      </div>
      <p class="text-xs opacity-60">
        Each workspace is given each file once, when its owner next opens it. A file added here
        reaches workspaces that already exist. A file a student deleted, renamed or moved is not
        given back, and a student's own file at the same path is left alone. New text for a file
        reaches only workspaces not given it yet.
      </p>
      {#if files.length === 0}
        <span class="text-xs opacity-60">None. Students start with an empty workspace.</span>
      {/if}
      {#each files as file, index (index)}
        <div class="border border-base-300 rounded p-2 flex flex-col gap-2">
          <div class="flex gap-2">
            <label class="input input-bordered input-sm flex items-center gap-2 grow">
              path
              <input type="text" class="grow font-mono" bind:value={file.path} />
            </label>
            <button class="btn btn-sm btn-error" onclick={() => files.splice(index, 1)}>Remove</button>
          </div>
          <textarea
            class="textarea textarea-bordered w-full min-h-32 font-mono text-xs"
            placeholder="content"
            bind:value={file.content}
          ></textarea>
          <details>
            <summary class="text-xs opacity-60 cursor-pointer">metadata (optional)</summary>
            <textarea
              class="textarea textarea-bordered w-full font-mono text-xs mt-1"
              bind:value={file.metadata}
            ></textarea>
          </details>
        </div>
      {/each}
      {#if skipped.length}
        <div class="alert alert-info text-sm">Skipped: {skipped.join(", ")}</div>
      {/if}
      {#if removesAllFiles}
        <div class="alert alert-warning text-sm">
          Saving will delete all of this event's existing starter files. Workspaces keep the
          copies they have.
        </div>
      {/if}
    </section>

    <section class="flex flex-col gap-2">
      <h2 class="font-semibold">5. Landing page</h2>
      <label class="input input-bordered flex items-center gap-2 w-full">
        Label
        <input type="text" class="grow" bind:value={label} placeholder={name || "e.g. In Class 16"} />
      </label>
      {#if quickLink}
        <div class="flex items-center gap-2">
          <code class="grow text-xs bg-base-200 rounded p-2 overflow-x-auto whitespace-nowrap">{quickLink}</code>
          <button class="btn btn-sm" onclick={() => copy(quickLink)}>Copy</button>
        </div>
        <span class="text-xs opacity-60">
          Paste into <code>quick</code> in <code>src/routes/courses.ts</code>.
        </span>
      {/if}
    </section>

    <section class="flex flex-col gap-2 pb-4">
      <button class="btn btn-primary w-full" disabled={Boolean(problem) || saving || loading} onclick={save}>
        {#if saving}<span class="loading loading-spinner loading-sm"></span>{/if}
        {choice === NEW ? "Create and save" : "Save changes"}
      </button>
      {#if problem}
        <span class="text-xs opacity-60">{problem}</span>
      {/if}
      {#each steps as step}
        <div
          class="text-sm"
          class:text-success={step.status === "ok"}
          class:text-error={step.status === "error"}
          class:opacity-60={step.status === "skipped"}
        >
          {step.status === "ok" ? "✓" : step.status === "error" ? "✗" : "–"}
          {step.label}{step.detail ? `: ${step.detail}` : ""}
        </div>
      {/each}
      {#if link && choice !== NEW && steps.length > 0 && !steps.some((s) => s.status === "error")}
        <div class="flex items-center gap-2">
          <a class="link text-sm font-mono break-all grow" href={link} target="_blank" rel="noopener noreferrer">{link}</a>
          <button class="btn btn-sm" onclick={() => copy(link)}>Copy</button>
        </div>
      {/if}
    </section>
  {/if}
</div>

<!-- TESTS, against the admin routes in memory (see `panel.harness.ts`). -->

<!--
  Save sends only what changed since the event was loaded or last saved:
  nothing at all for an event left as it was, and only the description after
  the description is edited. So a second press sends nothing more, an
  unchanged slug is never refused as taken by its own event, the release is
  never set to what it was, and the starter files are never replaced by the
  same set.
-->
{#snippet savesOnlyWhatChanged(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      coursesList: () => h.COURSES,
      courseEventsForCourse: () => [h.listed("E1", "Week 1")],
      releasePreview: h.preview,
      courseEventSlugGet: () => "week-1",
      courseEventDescriptionGet: () => "Be kind.",
      getAdminFsStarter: () => ({ "hello.py": { content: "print(1)", metadata: null } }),
      courseEventCreate: () => ({ id: "E2", slug: null }),
      courseEventReleaseSet: () => null,
      courseEventSlugSet: () => null,
      courseEventDescriptionPost: () => null,
      postAdminFsStarter: () => ({ actions: [] }),
    });
    const writes = () => h.writes(server);
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);
      await user.click(panel.combobox(1));
      await user.click(panel.option("Week 1"));
      await h.sleep(10);
      expect(panel.root.querySelector("textarea")?.value).toBe("Be kind.");

      await user.click(panel.button("Save changes"));
      await h.sleep(10);
      expect(writes()).toEqual([]);
      expect(panel.root.textContent).toContain("Set slug: unchanged (week-1)");
      expect(panel.root.textContent).toContain("Set release: unchanged");

      await user.type(panel.root.querySelector("textarea")!, " Always.");
      await user.click(panel.button("Save changes"));
      await h.sleep(10);
      await user.click(panel.button("Save changes"));
      await h.sleep(10);
      expect(writes()).toEqual([
        ["courseEventDescriptionPost", { course_event_id: "E1", description: "Be kind. Always." }],
      ]);
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}

<!--
  A new event's release goes with it, as the fields show it: a date, a time
  and a zone, never an instant worked out here. An event that exists has its
  release loaded, and a change to it alone is set alone.
-->
{#snippet sendsTheReleaseAsAWallClockAndZone(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      coursesList: () => h.COURSES,
      courseEventsForCourse: () => [h.listed("E1", "Week 1", "2027-01-05T09:00", "Europe/Berlin")],
      releasePreview: h.preview,
      courseEventSlugGet: () => "week-1",
      courseEventDescriptionGet: () => "",
      getAdminFsStarter: () => ({}),
      courseEventCreate: ({ requestBody }: any) => ({
        id: "E2",
        slug: "week-2",
        ...h.preview({ releaseLocal: requestBody.release_local, timeZone: requestBody.time_zone }),
      }),
      courseEventReleaseSet: ({ requestBody }: any) =>
        h.preview({ releaseLocal: requestBody.release_local, timeZone: requestBody.time_zone }),
      courseEventSlugSet: () => null,
      courseEventDescriptionPost: () => null,
      postAdminFsStarter: () => ({ actions: [] }),
    });
    const panel = h.mounted(Panel);
    const field = (type: string) => panel.root.querySelector(`input[type="${type}"]`) as HTMLInputElement;
    const zone = () => panel.root.querySelector('[data-region="release"] select') as HTMLSelectElement;
    const setTime = (value: string) => {
      field("time").value = value;
      field("time").dispatchEvent(new Event("input", { bubbles: true }));
    };
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);
      const today = field("date").value;
      expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(field("time").value).toBe("00:00");

      await user.type(panel.root.querySelector('input[placeholder^="e.g. Lecture"]')!, "Week 2");
      setTime("09:15");
      await user.selectOptions(zone(), "America/New_York");
      await h.sleep(10);
      await user.click(panel.button("Create and save"));
      await h.sleep(10);
      expect(h.writes(server)).toEqual([
        [
          "courseEventCreate",
          {
            course_id: "K1",
            name: "Week 2",
            description: "",
            chat_endpoint: "",
            release_local: `${today}T09:15`,
            time_zone: "America/New_York",
            error_on_duplicate: true,
          },
        ],
      ]);
      expect(panel.root.textContent).toContain("Set release: sent with the new event");

      await user.click(panel.combobox(1));
      await user.click(panel.option("Week 1"));
      await h.sleep(10);
      expect([field("date").value, field("time").value, zone().value]).toEqual([
        "2027-01-05",
        "09:00",
        "Europe/Berlin",
      ]);
      setTime("10:30");
      await h.sleep(10);
      await user.click(panel.button("Save changes"));
      await h.sleep(10);
      expect(h.writes(server).slice(1)).toEqual([
        ["courseEventReleaseSet", { course_event_id: "E1", release_local: "2027-01-05T10:30", time_zone: "Europe/Berlin" }],
      ]);
      expect(panel.root.textContent).toContain("Set release: 2027-01-05T10:30 Europe/Berlin");
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}
