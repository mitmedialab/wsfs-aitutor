/**
 * N real wsfs clients against the real backend.
 *
 * Not a request generator: each of these is `connect()` from the shipped
 * client, with its outbox, its sync loop, its content cache and its retry
 * behavior. What is being tested is the guarantee the client makes -- that
 * work either lands or is refused out loud, and never quietly disappears --
 * under the concurrency the server is being asked to survive.
 */
const ROOT =
  process.env.WSFS_ROOT ??
  new URL("../../frontend/src/lib/wsfs", import.meta.url).pathname;

const { connect } = await import(`${ROOT}/workspace.ts`);
const { http } = await import(`${ROOT}/transport.ts`);

type Person = {
  email: string;
  token: string;
  user_id: string;
  workspace: string;
};
type Manifest = {
  run: string;
  api: string;
  shared_workspace: string;
  people: Person[];
};

const manifest: Manifest = JSON.parse(
  await (await import("node:fs/promises")).readFile(process.argv[2], "utf8"),
);

const WRITES = Number(process.env.WRITES ?? 8);
const FLAKY = Number(process.env.FLAKY ?? 0); // fraction of requests to break

const sleep = (ms: number) => new Promise((wake) => setTimeout(wake, ms));

/**
 * `fetch`, optionally unreliable.
 *
 * Stands in for the network somebody actually has: requests that never arrive
 * and connections cut mid-stream. Installed globally because that is where
 * the client reaches for it, and it is what an unstable network looks like
 * from inside a page.
 */
const realFetch = globalThis.fetch;
let broken = 0;
const answered = new Map<number, number>();
const count = (status: number) =>
  answered.set(status, (answered.get(status) ?? 0) + 1);

const TRACE = process.env.TRACE === "1";
const trace: string[] = [];
let clock = 0;

globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  if (FLAKY > 0 && Math.random() < FLAKY) {
    broken += 1;
    throw new TypeError("Failed to fetch");
  }
  const at = ++clock;
  let said = "";
  if (TRACE && /\/(transactions|initialize)(\?|$)/.test(String(url))) {
    try {
      const body = JSON.parse(String(init.body));
      said = Array.isArray(body.outbox)
        ? `INITIALIZE carrying [${body.outbox
            .map((o: any) => `${o.op} id=${o.id} tx=${o.transaction}`)
            .join(" ; ")}]`
        : `${body.op}|${body.name ?? "-"}|tx=${body.transaction}|id=${body.id}|seen=${body.content_version ?? body.seen_versions ?? "-"}`;
    } catch {
      said = "unparsed";
    }
  }
  const response = await realFetch(url, init as never);
  count(response.status);
  if (TRACE && said) {
    const copy = response.clone();
    const answer = await copy.text().catch(() => "");
    const back = ++clock;
    trace.push(`sent#${at} answered#${back} ${said} -> ${response.status} ${answer.slice(0, 70)}`);
  }
  return response;
}) as never;

type Run = {
  who: string;
  workspace: string;
  submitted: string[];
  wrote: Map<string, string>; // path -> the text this client last wrote
  refused: string[];
  client: any;
};

const opened = (person: Person, workspace: string): Run => {
  const client = connect({
    workspace,
    transport: http(`${manifest.api}/wsfs`, async () => ({
      Authorization: `Bearer ${person.token}`,
    })),
  });
  return {
    who: person.email,
    workspace,
    submitted: [],
    wrote: new Map(),
    refused: [],
    client,
  };
};

/**
 * Everyone this client can see, by path.
 *
 * A workspace holds only its starter files when the clients connect, so
 * there is nothing of theirs to wait for at connect time -- the round trip
 * is proved by work settling, not by an announcement that never comes. What
 * this is for is the OTHER half: whether a client learns about writes it did
 * not make, which is the stream doing its job and the only thing that makes
 * a shared workspace shared.
 */
const seen = (run: Run): string[] => {
  const view = run.client.index();
  const paths: string[] = [];
  for (const entry of run.client.entries().values()) {
    const at = view.pathOf?.(entry.id) ?? entry.name;
    if (at !== undefined) paths.push(String(at));
  }
  return paths.sort();
};

const typed = (who: string, path: string, n: number) =>
  `# ${who}\n${Array.from({ length: n }, (_, i) => `line ${i} of ${path}`).join("\n")}\n`;

/** One client's session: make a file, edit it repeatedly, keep the receipts. */
const worked = async (run: Run, label: string) => {
  const path = `${label}.py`;
  const first = typed(run.who, path, 1);
  const made = run.client.create(path, first);
  run.submitted.push(made.transaction);
  run.wrote.set(path, first);
  void made.settled
    .then((r: any) => {
      if (r?.rejected) run.refused.push(`create ${path}: ${JSON.stringify(r).slice(0, 160)}`);
    })
    .catch((e: unknown) => run.refused.push(`create threw: ${e}`));

  for (let n = 2; n <= WRITES; n += 1) {
    await sleep(30 + Math.random() * 120); // a person typing, roughly
    const text = typed(run.who, path, n);
    const write = run.client.write(path, text);
    run.submitted.push(write.transaction);
    run.wrote.set(path, text);
    void write.settled
      .then((r: any) => {
        if (r?.rejected) run.refused.push(`write ${n}: ${JSON.stringify(r).slice(0, 200)}`);
      })
      .catch((e: unknown) => run.refused.push(`write ${n} threw: ${e}`));
  }
};

/** Everything this client sent has been answered for. */
const quiet = async (run: Run, within = 120_000) => {
  const started = Date.now();
  let left = run.client.unsettled(run.submitted);
  while (left.length > 0 && Date.now() - started < within) {
    await sleep(250);
    left = run.client.unsettled(run.submitted);
  }
  return left;
};

const main = async () => {
  const scenario = process.argv[3] ?? "own";
  const howMany = Number(process.argv[4] ?? manifest.people.length);

  const runs: Run[] =
    scenario === "shared"
      ? manifest.people
          .slice(0, howMany)
          .map((p) => opened(p, manifest.shared_workspace))
      : manifest.people.slice(0, howMany).map((p) => opened(p, p.workspace));

  console.log(
    `${runs.length} clients · scenario ${scenario} · ${WRITES} writes each` +
      (FLAKY > 0 ? ` · ${Math.round(FLAKY * 100)}% of requests broken` : ""),
  );

  const started = Date.now();

  // Everyone works at once. In the shared scenario they are all writing into
  // one workspace, which is the case the per-workspace controller serializes.
  await Promise.all(
    runs.map((r, i) =>
      worked(r, scenario === "shared" ? `${r.who.split("@")[0]}` : `file-${i}`),
    ),
  );

  const stragglers = await Promise.all(runs.map((r) => quiet(r)));
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  // -- what has to be true ------------------------------------------------
  const submitted = runs.reduce((n, r) => n + r.submitted.length, 0);
  const unsettled = stragglers.reduce((n, left) => n + left.length, 0);

  /**
   * Polled, not sampled once.
   *
   * `unsettled` empty means every transaction was ANSWERED; it does not mean
   * the stream has carried the confirmation back, and `read` answers from the
   * confirmed view. Checking the instant the last answer lands races the
   * event that makes it visible -- which reported a good write as a lost one.
   * If this never converges it is a real failure; if it converges in
   * milliseconds it was always only early.
   */
  const settles = async (run: Run, path: string, expected: string) => {
    // 60s, because `loop.ts` backs off up to 30s between reconnects: a client
    // whose stream dropped twice is not a client that lost anything, it is a
    // client that has not been told yet. Anything still wrong after a full
    // backoff cycle is a real failure.
    const started = Date.now();
    const until = started + 60_000;
    for (;;) {
      const held = await run.client.read(path).catch(() => undefined);
      const text = held?.kind === "text" ? held.text : undefined;
      if (text === expected) {
        const waited = Date.now() - started;
        if (waited > 2_000) late.push(`${run.who} converged after ${(waited / 1000).toFixed(1)}s`);
        return text;
      }
      if (Date.now() > until) return text;
      await sleep(200);
    }
  };

  let wrong = 0;
  const late: string[] = [];
  const mismatches: string[] = [];
  for (const run of runs) {
    for (const [path, expected] of run.wrote) {
      const text = await settles(run, path, expected);
      if (text !== expected) {
        wrong += 1;
        // What the client BELIEVES, so a stale confirmed view can be told
        // apart from a write that never landed.
        const entry = [...run.client.entries().values()].find(
          (e: any) => e.name === path,
        );
        if (mismatches.length < 6)
          mismatches.push(
            `${run.who} ${path}\n        holds=${JSON.stringify(text)?.slice(0, 45)}` +
              `\n        client thinks version=${entry?.content_version}` +
              `\n        last tx submitted=${run.submitted[run.submitted.length - 1]}` +
              `\n        entries known=${run.client.entries().size}`,
          );
      }
    }
  }

  for (const run of runs) run.client.stop();

  console.log(`  ${elapsed}s · ${submitted} transactions submitted`);
  console.log(`  unsettled after settling: ${unsettled}`);
  console.log(`  files whose content is not what was last written: ${wrong}`);
  console.log(`  clients that were merely late (caught up on reconnect): ${late.length}`);
  for (const line of late.slice(0, 4)) console.log(`      ~ ${line}`);
  if (FLAKY > 0) console.log(`  requests broken on purpose: ${broken}`);
  console.log(
    `  server answered: ${[...answered.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([status, n]) => `${status}×${n}`)
      .join(" ")}`,
  );
  for (const line of mismatches) console.log(`    ! ${line}`);

  // Every client must have learned about its own work coming back from the
  // server, and in a shared workspace about everybody else's too. Counted by
  // the paths the clients wrote, not every file: the workspace's starter
  // files were there before any of them.
  let blind = 0;
  const expected = scenario === "shared" ? runs.length : 1;
  const ours = (run: Run) =>
    new Set((scenario === "shared" ? runs : [run]).flatMap((r) => [...r.wrote.keys()]));
  const learned = (run: Run) => {
    const want = ours(run);
    return seen(run).filter((p) => want.has(p.replace(/^\//, ""))).length;
  };
  for (const run of runs) {
    const until = Date.now() + 15_000;
    while (learned(run) < expected && Date.now() < until) await sleep(200);
    if (learned(run) < expected) blind += 1;
  }
  console.log(
    `  clients seeing all ${expected} expected file(s) via the stream: ${runs.length - blind}/${runs.length}`,
  );

  const ok = unsettled === 0 && wrong === 0 && blind === 0;
  const refused = runs.flatMap((r) => r.refused);
  console.log(`  writes the server refused: ${refused.length}`);
  for (const line of refused.slice(0, 4)) console.log(`    · ${line}`);
  if (TRACE) {
    // Only the entries that were refused: the whole trace is noise, and what
    // matters is what else happened to THAT entry, in order.
    const guilty = new Set(
      trace
        .filter((line) => line.includes("409"))
        .map((line) => line.match(/id=([0-9a-f-]+)/)?.[1])
        .filter(Boolean) as string[],
    );
    for (const id of guilty) {
      console.log(`  --- everything sent for entry ${id} ---`);
      for (const line of trace)
        if (line.includes(id)) console.log(`    ${line}`);
    }
  }
  console.log(ok ? "  RESULT: no work lost" : "  RESULT: FAILED");
  process.exit(ok ? 0 : 1);
};

await main();
