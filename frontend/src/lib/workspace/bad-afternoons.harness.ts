/**
 * Afternoons at random, with everything that can go wrong going wrong
 * (`rooms.ts`'s `BadAfternoons` and `AfternoonsInTwoTabs`). The same one again for the same seed.
 * `backend/wsfs/__tests__/protocol.py` is its counterpart, with the real
 * backend and a small model of this side.
 *
 * EVERY WORD TYPED IS MARKED, so what became of it can be counted: in the end
 * the file, its document and every page say the same, each word nobody deleted
 * is there once, and each that somebody deleted is there no more.
 *
 * AND EVERY SAVE IS WHAT ITS AUTHOR SAW: the server has each one in the end, to
 * the letter, whatever became of it, since that is what a snapshot names. Only a
 * page that is killed takes one with it, if it was made in that last moment.
 *
 * AND EVERY SNAPSHOT NAMES WHAT WAS ON SCREEN: the text of the version that it
 * names is the one its author was looking at, whether the file was open or not, and
 * whether its document had come or not.
 *
 * LOOKED AT IN THE MIDDLE TOO, whenever everything has been back for a minute: what
 * goes wrong is often put right by the next thing that anybody does, and nobody may
 * do anything next.
 *
 * `isMadeAgain`: and the file gets another document now and then, or the backend is
 * put back to a backup, which has less of the file, or none of it, and then it is
 * made again by whoever has it open. What no page had on screen then is gone, and so may
 * be what had gone to its author's history since that backup was made. Nothing is
 * there twice then either. What was in no save by then is in its author's
 * history; and a deletion that was in none is undone. (Words are looked for in histories only:
 * a page has to give the server what only its machine's copy has.)
 *
 * `isInTwoTabs`: and most of it happens to one person's two tabs, which share the
 * outbox that the app itself keeps (`../wsfs/indexed.ts`, over a stand-in for IndexedDB).
 */
import { vi } from "vitest";
import { InView } from "./inview.svelte";
import { OpenFile } from "./open-file.svelte";
import { RunHistory } from "./runs.svelte";
import { createSnapshotTaker, submitSnapshot } from "./snapshot";
import { createMachine, createWorld, pass, type Page } from "./world.harness";

const STEPS = 60;
/** How long a save takes to be in the outbox, in ms, on this test's clock. */
const TO_THE_OUTBOX_MS = 250;
/** For a save that waits behind another to be kept as its difference from that. */
const LONG_ENOUGH = "a line that nobody marked, so that what is typed is little beside it\n".repeat(4);
const wordsIn = (text: string): string[] => text.match(/<\d+>/g) ?? [];

/** The same numbers for the same seed. */
const random = (seed: number) => {
  const most = 2 ** 31 - 1;
  let at = seed * 7919;
  return () => (at = (at * 48271) % most) / most;
};

/** What happens, and how often, when it is about one person's two tabs, which send each other's saves. */
const IN_TWO_TABS: Record<string, number> = {
  type: 12,
  "a page's requests get no answer for a while": 6,
  "a page's connection goes for a while": 4,
  "the browser with two tabs goes, and comes back": 3,
  "kill a page": 5,
  "a minute's rest": 1,
  wait: 3,
};

const spendAnAfternoon = async (seed: number, { isMadeAgain, isInTwoTabs }: { isMadeAgain: boolean; isInTwoTabs: boolean }): Promise<string[]> => {
  const next = random(seed);
  const pick = <T>(from: T[]): T => from[Math.floor(next() * from.length)]!;
  const world = createWorld({ f: `one\ntwo\nthree\n${LONG_ENOUGH}` });
  // Every wait that is drawn at random is the same one again, too.
  vi.spyOn(Math, "random").mockImplementation(random(seed + 0.5));
  const { server, service } = world;
  // Now and then the server does what it is asked, and its answer is lost, with the word of it to everybody.
  server.loseAnswers(() => next() < 0.05);
  service.slowness = () => (next() < 0.2 ? next() * 3_000 : 0);
  const alive = new Set<string>();
  const gone = new Set<string>();
  const mayBeGone = new Set<string>();
  const did: string[] = [];
  const wrong: string[] = [];
  /** Each snapshot taken, what was on screen then, and whose page it was. */
  const snapshots = new Map<string, { screen: string; at: number; page: Page }>();
  let putBack: (() => void) | undefined;
  let number = 0;
  const word = () => {
    const made = `<${(number += 1)}>`;
    alive.add(made);
    return made;
  };

  const [mine, theirs] = [createMachine(), createMachine()];
  /** Two people, one of them with a second tab, and somebody who may only read. */
  const places = [
    { machine: mine, by: "me" },
    { machine: mine, by: "me" },
    { machine: theirs, by: "somebody else" },
    { machine: createMachine(), by: "a reader", readonly: true },
  ].map((place) => ({ readonly: false, ...place, silentUntil: 0, page: undefined as unknown as Page, tab: undefined as OpenFile | undefined }));
  type Place = (typeof places)[number];
  /** As `FileView.svelte` does: the file's text as this browser has it, or can get it, and then its document. */
  const openTab = async (place: Place) => {
    const { page, readonly } = place;
    const { rooms, workspace } = page;
    const tab = (place.tab = new OpenFile({ id: "E-f", path: "f" } as never, rooms, {}, workspace, readonly));
    while (page.isAlive && place.tab === tab && tab.sharedText === undefined) {
      const version = workspace.shown("E-f")?.version ?? null;
      const read = workspace.entries().has("E-f") ? await workspace.read("f").catch(() => undefined) : undefined;
      if (read?.kind === "text" && page.isAlive && place.tab === tab) tab.share(read.text, version);
      else await new Promise((wake) => setTimeout(wake, 500));
    }
  };
  const closeTab = async (place: Place) => {
    place.tab?.sharedText?.dispose();
    place.tab = undefined;
    await place.page.rooms.close("E-f");
  };
  const comeBack = async (place: Place) => {
    place.page = await world.openPage(place.machine, place);
    const { submit } = place.page.client.transport;
    place.page.client.transport.submit = async (...given) => {
      if (Date.now() < place.silentUntil) {
        while (Date.now() < place.silentUntil) await new Promise((wake) => setTimeout(wake, 500));
        throw new Error("no answer in time");
      }
      const answer = await submit(...given);
      if (next() < 0.15) throw new Error("answer lost");
      return answer;
    };
    void openTab(place);
    await pass(500);
  };
  const pages = () => places.map(({ page }) => page);
  /** Those it is about. */
  const busy = isInTwoTabs ? places.filter(({ machine }) => machine === mine) : places;
  const ready = () => busy.filter(({ page, readonly }) => !readonly && page.room()?.ready && !page.room()!.isClosing).map(({ page }) => page);

  const steps: [weight: number, name: string, step: () => Promise<void> | void][] = [
    [10, "type", () => {
      const page = pick(ready());
      const text = page?.says();
      if (text === undefined) return;
      const edges = [0, ...[...text.matchAll(/<\d+>|\n/g)].map((found) => found.index + found[0].length)];
      page.type(word() + pick(["", "", "\n"]), { at: pick(edges), isSaved: next() < 0.7 });
    }],
    [3, "delete", () => {
      const page = pick(ready());
      const found = page && pick(wordsIn(page.says()!));
      if (!page || !found) return;
      const { text } = page.room()!;
      text.delete(text.toString().indexOf(found), found.length);
      alive.delete(found);
      gone.add(found);
      if (next() < 0.7) page.room()!.send();
    }],
    // At the end: before a word, it would share that one's bracket, and go with it.
    [2, "a program writes", () => void (server.names().includes("f") && server.store("f", `${world.file()}\n# ${word()}`))],
    [2, "the service goes, or comes back", () => service.away(!service.isAway)],
    [2, "the backend goes, or comes back", () => world.backendAway(next() < 0.4, pages())],
    [2, "the service is killed, and starts again", () => service.kill()],
    [2, "a page's connection to the service brings nothing more", () => {
      const room = pick(places).page.room();
      if (room) service.silence(room.doc);
    }],
    // It hears of that by its stream, and takes what it saves, as a run does, for the newest.
    [3, "a page saves over a version whose words it hasn't been sent", async () => {
      const [page, other] = [pick(ready()), pick(ready())];
      if (!page || !other || page === other) return;
      service.silence(page.room()!.doc);
      other.type(word());
      await pass(next() * 2_000);
      if (page.room()?.ready && !page.room()!.isClosing) page.room()!.send("run");
      if (next() < 0.5) await rest();
    }],
    [3, "run the file, open or not", () => {
      const { page, readonly, tab } = pick(places);
      const { workspace } = page;
      const shown = workspace.shown("E-f")?.payload;
      const screen = tab?.sharedText?.source ?? (shown?.kind === "text" ? shown.text : undefined);
      if (screen === undefined || readonly || !workspace.entries().has("E-f")) return;
      const openFiles = new Map(tab === undefined ? [] : [["E-f", tab]]);
      const take = createSnapshotTaker({ workspace, openFiles, inView: new InView(), runs: new RunHistory({ remember: false }) });
      const { transaction, settled } = submitSnapshot(workspace, take, "run").submission;
      settled.catch(() => undefined);
      snapshots.set(transaction, { screen, at: Date.now(), page });
    }],
    // Of a file that is closed: refused if somebody else's version comes first, and nobody is shown it then.
    [2, "a program on a page writes the file, which is closed", async () => {
      const place = pick(places);
      const { page, readonly } = place;
      if (readonly || !page.room()?.ready) return;
      await closeTab(place);
      const shown = page.workspace.shown("E-f")?.payload;
      if (shown?.kind === "text") page.workspace.write("f", `${shown.text}# written\n`).settled.catch(() => undefined);
      await pass(next() * 1_000);
      void openTab(place);
    }],
    // Another tab may send what waits here meanwhile, and this one hears of that by its stream.
    [3, "a page's requests get no answer for a while", () => void (pick(busy).silentUntil = Date.now() + next() * 30_000)],
    [2, "a page's connection goes for a while", async () => {
      const { page } = pick(busy);
      if (world.isBackendAway()) return;
      page.client.online(false);
      await pass(next() * 5_000);
      if (page.isAlive && !world.isBackendAway()) page.client.online(true);
    }],
    [2, "the browser with two tabs goes, and comes back", async () => {
      const tabs = places.filter(({ machine }) => machine === mine);
      for (const { page } of tabs) page.kill();
      for (const place of tabs) await comeBack(place);
    }],
    [1, "a minute's rest", () => rest()],
    [2, "kill a page", async () => {
      const place = pick(busy);
      place.page.kill();
      await comeBack(place);
    }],
    [1, "leave a page", async () => {
      const place = pick(places);
      place.page.leave();
      await comeBack(place);
    }],
    [2, "close the file and open it again", async () => {
      const place = pick(places);
      if (!place.page.room()?.ready) return;
      await closeTab(place);
      await pass(next() * 3_000);
      void openTab(place);
    }],
    [6, "wait", () => pass(next() * 8_000)],
  ];
  /** The backend lost what it had, but for this. What is on no page any more went with it. */
  const goBack = (to: () => void) => {
    world.backendAway(true, pages());
    const inHistories = [...server.refused];
    to();
    for (const one of wordsIn(inHistories.slice(server.refused.length).join("\n"))) mayBeGone.add(one);
    const said = ready().map((page) => page.says()).join("\n");
    for (const one of alive) if (!said.includes(one)) alive.delete(one);
    world.backendAway(false, pages());
  };
  if (isMadeAgain)
    steps.push([2, "a backup is made", () => {
      // Not while a write from outside waits: put back, it would be made in the document a second time ("Known limits" in SYNCING.md).
      if (server.names().includes("f") && server.writesWaiting("f") === 0) putBack = server.backUp("f");
    }], [2, "the last backup is put back", () => {
      if (putBack !== undefined && server.names().includes("f")) goBack(putBack);
    }], [2, "the file gets another document", () => {
      if (!server.names().includes("f")) return;
      server.makeAgain("f");
      // The backend was started again to find that out, which cut every stream.
      if (world.isBackendAway()) return;
      world.backendAway(true, pages());
      world.backendAway(false, pages());
    }], [1, "a backup from before the file was made is put back", async () => {
      if (ready().length === 0) return;
      goBack(() => server.lose("f"));
      await pass(15_000);
    }]);
  /** What isn't as it has to be, once everything has been back for a while. */
  const findWrong = (): string[] => {
    const file = world.file();
    const found = wordsIn(file);
    const kept = isMadeAgain ? wordsIn(server.refused.join("\n")) : [];
    /** The page may have been killed before a save of its was in the outbox. */
    const wentWithItsPage = (at: number, killedAt = Infinity) => killedAt - at <= TO_THE_OUTBOX_MS;
    return [
      ...[...world.saves.values()].filter(({ said, screen }) => said !== screen).map(() => "a save isn't what its author saw"),
      ...[...world.saves].filter(([transaction, { said, at, page }]) => server.everHad.get(transaction) !== said && !wentWithItsPage(at, page.killedAt)).map(([transaction]) => `no such save ${transaction}`),
      ...[...snapshots].filter(([transaction, { screen, at, page }]) => {
        if (wentWithItsPage(at, page.killedAt)) return false;
        // It came while the backend had no such file, after an old backup was put back.
        if (server.snapshotsOfNothing.has(transaction) && !server.snapshots.has(transaction)) return false;
        const named = server.snapshots.get(transaction)?.get("E-f");
        return named == null || server.everHad.get(named) !== screen;
      }).map(([transaction]) => `a snapshot isn't of what was on screen ${transaction}`),
      ...[...alive].filter((one) => !found.includes(one) && !kept.includes(one) && !mayBeGone.has(one)).map((one) => `lost ${one}`),
      ...[...gone].filter((one) => found.includes(one) && !isMadeAgain).map((one) => `back ${one}`),
      ...(new Set(found).size === found.length ? [] : ["said twice"]),
      // Of the document that the page has: if the file got another after the last save, nobody has been told yet.
      // And not of somebody who may only read, who may be alone in one and can't bring it up.
      ...places.filter(({ readonly }) => !readonly).map(({ page }) => page).filter((page) => service.says("E-f", page.room()?.document ?? "") !== file).map(() => "a document says something else"),
      // Or it says so: a reader's page alone may have what a backup that was put back lacks ("Known limits" in SYNCING.md).
      ...places
        .filter(({ page }) => page.says() !== file)
        .filter(({ page, readonly }) => !(isMadeAgain && readonly && page.room()?.notInFileSince() !== undefined))
        .map(() => "a page says something else"),
      ...pages().filter((page) => page.room()?.unsavedSince() !== undefined).map(() => "a page says it is unsaved"),
    ];
  };
  const calm = async (ms: number) => {
    for (const place of places) place.silentUntil = 0;
    service.away(false);
    world.backendAway(false, pages());
    await pass(ms);
  };
  /** Everything is back, and nobody does anything. */
  const rest = async () => {
    await calm(75_000);
    wrong.push(...findWrong().map((what) => `${what}, after step ${did.length}`));
  };
  if (isInTwoTabs) for (const step of steps) step[0] = IN_TWO_TABS[step[1]] ?? 0;
  const total = steps.reduce((sum, [weight]) => sum + weight, 0);

  for (const place of places) await comeBack(place);
  const log: unknown[] = [];
  const began = Date.now();
  for (let n = 0; n < STEPS && wrong.length === 0; n += 1) {
    let at = next() * total;
    const [, name, step] = steps.find(([weight]) => (at -= weight) < 0)!;
    did.push(name);
    await step();
    if (process.env.TRACE) log.push([n, Date.now() - began, name, pages().map((page) => page.says()?.replaceAll("\n", "|")), world.file().replaceAll("\n", "|"), service.isAway, world.isBackendAway()]);
    await pass(next() * 500);
  }

  await calm(180_000);
  wrong.push(...findWrong());
  if (process.env.TRACE) (await import("node:fs")).writeFileSync(process.env.TRACE, JSON.stringify({ log, versions: server.versionIds("f").map((id, n) => [id, server.versions("f")[n]]), wrong, end: { file: world.file(), shared: world.shared(), head: server.versionIds("f").at(-1), documentName: server.documentName("f"), pages: places.map(({ page, by, readonly }) => ({ by, readonly, says: page.says(), document: page.room()?.document, ready: page.room()?.ready, live: page.room()?.isLive, hasAll: page.room()?.hasAll, caughtUp: page.room()?.isCaughtUp, unsaved: page.room()?.unsavedSince(), closing: page.room()?.isClosing, replacement: page.room()?.replacement })) }, saves: [...world.saves].map(([id, one]) => [id, one.at - began, one.page.killedAt && one.page.killedAt - began, one.said, one.screen, server.everHad.get(id)]) }, null, 1));
  for (const page of pages()) page.kill();
  return wrong.map((what) => `afternoon ${seed}: ${what}`).concat(wrong.length ? did.join(", ") : []);
};

/** What went wrong on a few afternoons, from the `first` on. `AFTERNOONS=200` (and a longer `--testTimeout`) for more. */
export const badAfternoons = async ({ first, isMadeAgain = false, isInTwoTabs = false }: { first: number; isMadeAgain?: boolean; isInTwoTabs?: boolean }) => {
  const wrong: string[] = [];
  const last = first + Number(process.env.AFTERNOONS ?? 4);
  for (let seed = first; seed < last; seed += 1) wrong.push(...(await spendAnAfternoon(seed, { isMadeAgain, isInTwoTabs })));
  return wrong;
};
