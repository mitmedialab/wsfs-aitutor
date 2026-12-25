/**
 * Files and folders dragged onto the explorer from outside the page are
 * uploaded where they were dropped.
 *
 *   1. files dragged over the space below the rows mark the root; over a
 *      folder's row, that row, painted as the tree paints a drop target
 *   2. a file dropped below the rows is at the top of the workspace, in the
 *      tree and on the server, holding what it held
 *   3. a folder dropped there keeps its shape: its files, a folder inside
 *      it, and an empty one
 *   4. a file dropped on a folder's row goes inside that folder, which is
 *      opened if it was closed
 *   5. a name already taken is numbered, as the Upload button numbers it
 *   6. dragging a row of the tree onto a folder still moves it
 *
 * A browser cannot be made to drag a real file from a real desktop, so the
 * drags are dispatched as the browser would dispatch them: `DragEvent`s at
 * the element under the point, carrying the items of a real `DataTransfer`
 * that holds `File`s made here. Two things a script's `DataTransfer` cannot
 * do are stood in for: Chromium ignores `dropEffect` set on one, so the event
 * carries its items in a plain object that can be read back; and its items
 * have no `webkitGetAsEntry()` entries, which is how a drop says it brought a
 * folder, so (3) carries entries made here in the shape Chromium's
 * `FileSystemDirectoryEntry` has. (Safari's engine does give an entry for a
 * made-up file, and then cannot read it, there being no such file on the
 * disk: it is left out, so the file is read as it is in Chromium.) Every file's contents are made up here.
 *
 *   node e2e/browser/drop-upload.mjs        # from the repo root, with the stack up
 *   APP=http://localhost:5174 DEV_ID=<id> BACKEND_URL=http://localhost:8001 node e2e/browser/drop-upload.mjs
 */
import { check, finish, session, until } from "./collab.mjs";

const ACTIVITY = process.env.ACTIVITY ?? "week-1-python";
const { browser, pages, errors } = await session("drop-upload", { tabs: 1, activity: ACTIVITY });
const [page] = pages;

/** Call the API as whoever the page is signed in as, with the token the app would use. */
const api = (method, path, body) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const { access_token } = await (await fetch("/backend/login/access_token", { credentials: "include" })).json();
      const response = await fetch(`/backend${path}`, {
        method,
        credentials: "include",
        headers: { Authorization: `Bearer ${access_token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    { method, path, body },
  );

const opened = await api("GET", `/workspace/default?slug_or_activity_id=${ACTIVITY}`);
const workspace = opened.body?.raw_workspace_id;

/** What the server holds, by path: a folder's ends in `/` and holds `null`, a file holds its text. */
const onServer = async () => {
  const initial = await api("POST", `/wsfs/workspaces/${workspace}/initialize`, { outbox: [] });
  const live = (initial.body?.entries ?? []).filter((entry) => !entry.deleted);
  const byId = new Map(live.map((entry) => [entry.id, entry]));
  const pathOf = (entry) => {
    const parent = entry.parent ? byId.get(entry.parent) : undefined;
    return `${parent ? `${pathOf(parent)}/` : ""}${entry.name}`;
  };
  const held = {};
  for (const entry of live) {
    if (entry.type === "folder") held[`${pathOf(entry)}/`] = null;
    else {
      const content = await api("GET", `/wsfs/workspaces/${workspace}/entries/${entry.id}/content`);
      held[pathOf(entry)] = content.body?.content ?? "";
    }
  }
  return held;
};

/** Every row the explorer draws, by path, with how deep it sits (1 is the top). */
const rows = () =>
  page.evaluate(() =>
    [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll('[data-type="item"]') ?? [])].map(
      (row) => ({ path: row.dataset.itemPath, level: row.getAttribute("aria-level") }),
    ),
  );
const drawn = async (path) => (await rows()).some((row) => row.path === path);

/** Opens a folder's row if it is closed, so what is inside it is drawn. */
const expand = async (folder) => {
  const row = page.locator(`file-tree-container [data-item-path="${folder}"]`).first();
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
  await until(page, async () => (await row.getAttribute("aria-expanded")) === "true", 5_000);
};

/**
 * Dispatches a drag of files at `where` -- `{ path }` for a row, `{ below: true }`
 * for the space under the last row -- as the browser would: at the element
 * under that point, composed, carrying the transfer. `files` are `[name,
 * text]`; `folder` is entries in the shape of a dropped folder's. Returns
 * what the page could see afterwards.
 */
const drag = (types, where, { files = [], folder } = {}) =>
  page.evaluate(
    ({ types, where, files, folder }) => {
      const host = document.querySelector("file-tree-container");
      const root = host.shadowRoot;
      let x;
      let y;
      if (where.path) {
        const row = root.querySelector(`[data-type="item"][data-item-path="${CSS.escape(where.path)}"]`);
        const box = row.getBoundingClientRect();
        [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
      } else {
        const box = host.getBoundingClientRect();
        [x, y] = [box.left + box.width / 2, box.bottom - 12];
      }
      const target = root.elementFromPoint(x, y) ?? host;

      const real = new DataTransfer();
      for (const [name, text] of files) real.items.add(new File([text], name));

      /** A dropped folder, as `webkitGetAsEntry()` hands one over: readers give their entries, then nothing. */
      const entryOf = ([name, inside]) =>
        typeof inside === "string"
          ? { isFile: true, isDirectory: false, name, file: (found) => found(new File([inside], name)) }
          : {
              isFile: false,
              isDirectory: true,
              name,
              createReader: () => {
                let left = Object.entries(inside).map(entryOf);
                return { readEntries: (found) => setTimeout(() => found(left.splice(0, left.length))) };
              },
            };
      const transfer = {
        types: [...real.types, ...(folder ? ["Files"] : [])],
        items: folder
          ? Object.entries(folder).map((one) => ({ kind: "file", type: "", webkitGetAsEntry: () => entryOf(one), getAsFile: () => null }))
          : [...real.items].map((item) => ({ kind: item.kind, type: item.type, webkitGetAsEntry: () => null, getAsFile: () => item.getAsFile() })),
        files: real.files,
        dropEffect: "none",
        effectAllowed: "all",
      };

      const seen = {};
      for (const type of types) {
        const event = new DragEvent(type, { bubbles: true, composed: true, cancelable: true, clientX: x, clientY: y, dataTransfer: real });
        Object.defineProperty(event, "dataTransfer", { value: transfer });
        transfer.dropEffect = "none";
        target.dispatchEvent(event);
        seen[type] = { taken: event.defaultPrevented, effect: transfer.dropEffect };
      }
      const marked = [...root.querySelectorAll('[data-item-drag-target="true"]')].map((row) => row.dataset.itemPath);
      return { seen, root: host.hasAttribute("data-root-drop-target"), marked, onRow: target.closest?.('[data-type="item"]')?.dataset.itemPath ?? null };
    },
    { types, where, files, folder },
  );

const ROOT_FILE = "dropped_root.py";
const ROOT_TEXT = "print('dropped at the root')\n";
const FOLDER = "dropped_folder";

try {
  check(typeof workspace === "string", "the workspace is found", JSON.stringify(opened).slice(0, 160));

  // 1. Where a drop would land is marked as files move over the tree.
  const below = await drag(["dragenter", "dragover"], { below: true }, { files: [[ROOT_FILE, ROOT_TEXT]] });
  check(below.onRow === null, "the point below the rows is on no row", JSON.stringify(below));
  check(below.seen.dragover.taken && below.seen.dragover.effect === "copy", "files over the space below the rows are taken, as a copy", JSON.stringify(below.seen));
  check(below.root && below.marked.length === 0, "and the root is marked", JSON.stringify(below));
  const gone = await drag(["dragleave"], { below: true }, { files: [[ROOT_FILE, ROOT_TEXT]] });
  check(!gone.root && gone.marked.length === 0, "and unmarked when the drag leaves", JSON.stringify(gone));

  // 2. A file dropped below the rows is at the top of the workspace.
  await drag(["dragenter", "dragover", "drop"], { below: true }, { files: [[ROOT_FILE, ROOT_TEXT]] });
  check(await until(page, () => drawn(ROOT_FILE)), `${ROOT_FILE} is in the explorer`, JSON.stringify(await rows()));
  check((await rows()).find((row) => row.path === ROOT_FILE)?.level === "1", "at the top level");
  check(
    await until(page, async () => (await onServer())[ROOT_FILE] === ROOT_TEXT, 20_000),
    "and on the server, holding what it held",
    JSON.stringify((await onServer())[ROOT_FILE]),
  );

  // 3. A folder keeps its shape: files, a folder inside it, an empty one.
  await drag(["dragenter", "dragover", "drop"], { below: true }, {
    folder: { [FOLDER]: { "inner.py": "x = 1\n", deeper: { "data.txt": "made up\n" }, empty: {} } },
  });
  const wanted = {
    [`${FOLDER}/`]: null,
    [`${FOLDER}/inner.py`]: "x = 1\n",
    [`${FOLDER}/deeper/`]: null,
    [`${FOLDER}/deeper/data.txt`]: "made up\n",
    [`${FOLDER}/empty/`]: null,
  };
  const holds = (held, expected) => Object.entries(expected).every(([path, content]) => path in held && held[path] === content);
  check(
    await until(page, async () => holds(await onServer(), wanted), 20_000),
    "a dropped folder is on the server with its files, its folder inside, and its empty folder",
    JSON.stringify(Object.keys(await onServer()).filter((path) => path.startsWith(FOLDER))),
  );
  check(await until(page, () => drawn(`${FOLDER}/`)), "and in the explorer");
  await expand(`${FOLDER}/`);
  check(
    await until(page, async () => (await drawn(`${FOLDER}/inner.py`)) && (await drawn(`${FOLDER}/deeper/`)) && (await drawn(`${FOLDER}/empty/`))),
    "with what is inside it",
    JSON.stringify(await rows()),
  );

  // 1, again: over a folder's row, that row is marked, and painted -- a row
  // nobody has selected, since the tree paints a drop target in the
  // selection's color.
  const paint = (path) =>
    page.evaluate(
      (path) =>
        getComputedStyle(
          document.querySelector("file-tree-container").shadowRoot.querySelector(`[data-type="item"][data-item-path="${CSS.escape(path)}"]`),
        ).backgroundColor,
      path,
    );
  const DEEPER = `${FOLDER}/deeper/`;
  const before = await paint(DEEPER);
  const onFolder = await drag(["dragenter", "dragover"], { path: DEEPER }, { files: [["into_folder.py", "y = 2\n"]] });
  const during = await paint(DEEPER);
  check(
    onFolder.onRow === DEEPER && !onFolder.root && JSON.stringify(onFolder.marked) === JSON.stringify([DEEPER]),
    "files over a folder's row mark that row, and not the root",
    JSON.stringify(onFolder),
  );
  check(during !== before, "and the row is painted as a drop target", `${before} → ${during}`);
  const onFile = await drag(["dragover"], { path: `${FOLDER}/inner.py` }, { files: [["into_folder.py", "y = 2\n"]] });
  check(JSON.stringify(onFile.marked) === JSON.stringify([`${FOLDER}/`]) && !onFile.root, "over a file inside a folder, the folder holding it", JSON.stringify(onFile));
  check((await paint(DEEPER)) === before, "and the row it was over before is painted as it was");

  // 4. A file dropped on a folder's row goes inside it.
  await drag(["dragover", "drop"], { path: `${FOLDER}/` }, { files: [["into_folder.py", "y = 2\n"]] });
  check(
    await until(page, async () => (await onServer())[`${FOLDER}/into_folder.py`] === "y = 2\n", 20_000),
    "a file dropped on a folder's row is in that folder on the server",
    JSON.stringify(Object.keys(await onServer())),
  );
  check(!("into_folder.py" in (await onServer())), "and not at the top");
  check(await until(page, () => drawn(`${FOLDER}/into_folder.py`)), "and in the folder in the explorer");
  const closed = await page.locator(`file-tree-container [data-item-path="${DEEPER}"]`).first().getAttribute("aria-expanded");
  await drag(["dragover", "drop"], { path: DEEPER }, { files: [["deep_note.txt", "deep\n"]] });
  check(
    await until(page, async () => (await onServer())[`${DEEPER}deep_note.txt`] === "deep\n", 20_000),
    "a file dropped on a closed folder's row is in that folder on the server",
    JSON.stringify(Object.keys(await onServer())),
  );
  check(
    closed !== "true" && (await until(page, () => drawn(`${DEEPER}deep_note.txt`))),
    "and the folder is opened, showing it",
    `expanded before: ${closed}; ${JSON.stringify(await rows())}`,
  );
  const after = await page.evaluate(() => ({
    root: document.querySelector("file-tree-container").hasAttribute("data-root-drop-target"),
    marked: document.querySelector("file-tree-container").shadowRoot.querySelectorAll('[data-item-drag-target="true"]').length,
  }));
  check(!after.root && after.marked === 0, "nothing is left marked after the drop", JSON.stringify(after));

  // 5. A name already taken is numbered.
  await drag(["dragenter", "dragover", "drop"], { below: true }, { files: [[ROOT_FILE, "print('second')\n"]] });
  const NUMBERED = "dropped_root-1.py";
  check(
    await until(page, async () => (await onServer())[NUMBERED] === "print('second')\n", 20_000),
    `dropping ${ROOT_FILE} again makes ${NUMBERED}`,
    JSON.stringify(Object.keys(await onServer())),
  );
  check((await onServer())[ROOT_FILE] === ROOT_TEXT, "and leaves the first one as it was");

  // 6. A row of the tree dragged onto a folder still moves.
  await until(page, () => drawn(NUMBERED));
  const source = page.locator(`file-tree-container [data-item-path="${NUMBERED}"]`).first();
  const destination = page.locator(`file-tree-container [data-item-path="${FOLDER}/"]`).first();
  await source.dragTo(destination);
  const moved = `${FOLDER}/${NUMBERED}`;
  check(
    await until(page, async () => {
      const held = await onServer();
      return held[moved] === "print('second')\n" && !(NUMBERED in held);
    }, 20_000),
    `dragging ${NUMBERED}'s row onto ${FOLDER} moves it there on the server`,
    JSON.stringify(Object.keys(await onServer())),
  );
  check(await until(page, () => drawn(moved)), "and in the explorer", JSON.stringify(await rows()));

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/drop-upload.png` });
} finally {
  await browser.close();
}
process.exit(finish());
