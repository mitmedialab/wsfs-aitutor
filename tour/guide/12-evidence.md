# How all this is tested
<!-- nav: The evidence -->

You are asked to believe a lot in the chapters before this one. This chapter says what stands behind it, what each kind of test can't see, and how to try to break it yourself.

There are three programs, and no single test has all of them at full speed. So the evidence comes in layers. Each layer is real where the one before it has a stand-in:

| Layer | Real | Stood in for | In CI |
|---|---|---|---|
| Tables and harnesses beside the browser's code | the browser's code | backend and host | yes |
| Backend suite | backend, Postgres | host and browser | yes |
| Host's own tests | host, Yjs, the provider that browsers join with | backend | yes |
| The seam script | host, backend, Postgres, the provider | the browser's own code | yes, briefly |
| Browser scripts in `e2e/browser` | all of it, in Chrome | nothing | **no** |

## Two rules, and how a rule becomes a test

[SYNCING.md](SYNCING.md) puts two rules over all others. A save's stored text is what that screen said, to the letter. And every word typed is in the file, in its document and on every screen, once.

Each numbered rule below those two names the tests that hold it. That is the quickest way into the evidence: pick the rule you doubt, and open the tests it names.

Most of the browser's tests are the type tables you met in [A student presses Run](#student-runs). A table gives arguments and what is expected. The compiler checks that they fit the function, and vitest calls it with them.

## Random histories

A hand-written test covers a failure that somebody thought of. Most of the faults in this branch were of the other kind: three ordinary things in an unlucky order. So three tests make up orders. Each has a seed, so a failure can be run again.

**Every word typed carries a number.** That makes "nothing lost, nothing twice" something to count. This is the end of a history in the backend's test, once everything is back up:

```snippet
file: backend/wsfs/__tests__/protocol.py
from: text = await self.world.text()
to: assert not (back := self.gone & {*found})
mark: await self.world.check_what_was_sent()
mark: assert not (lost :=
mark: assert len({*found}) == len(found)
```

`check_what_was_sent` is the first rule: every save is read back by its id and compared with what was on its author's screen. (`self.kept()` is empty in most histories. Only where the file gets another document may a word be in its author's history instead.)

In the browser, the same idea is one table. An empty list means that nothing went wrong:

```snippet
file: frontend/src/lib/workspace/rooms.ts
from: * WHATEVER GOES WRONG, NOTHING TYPED IS LOST OR SAID TWICE
to: * A DOCUMENT THAT BEGINS HERE
```

The third is the host's, `hocuspocus/test/afternoons.test.ts`. It checks the second rule alone, since the host never sees a save.

**By default they are short:** 8 seeds of 45 steps in the backend, each in two kinds; 20 afternoons in the browser; 12 in the host. That guards against breaking what works. To look for new faults, ask for more:

```run
cd frontend && AFTERNOONS=200 npx vitest run src/lib/workspace/rooms.ts --testTimeout 3600000
cd hocuspocus && AFTERNOONS=200 npm test
cd backend && PROTOCOL_SEEDS=0-400 poetry run pytest wsfs/__tests__/protocol.py
```

The last one needs a Postgres, and the variables that `.github/workflows/test.yml` sets for the suite. `test.sh` doesn't pass `PROTOCOL_SEEDS` on to its container.

## Would the test notice?

A random test that passes may be a test that sees nothing. So the backend's has a list of faults. Each takes one guarantee out of the backend, and the test must then fail:

```snippet
file: backend/wsfs/__tests__/protocol.py
from: BREAKS: list[
to: @pytest.mark.parametrize("broken"
```

One of them, for example, lets a dead host store a document after the next one has loaded it:

```snippet
file: backend/wsfs/__tests__/protocol.py
from: def _take_a_store_from_any_host(
to: BREAKS: list[
```

If a change to the test ever blinds it to one of these, `test_it_notices` fails. **The other two random tests have no such list.** That they notice was tried by hand as they were written, and nothing keeps it so.

## Four stand-ins, and what pins them

A stand-in is only as good as its likeness. There are four, all written by hand:

| Stand-in | Stands in for | Used by |
|---|---|---|
| `backend/wsfs/__tests__/stand_in_host.py` | the host | the backend's suite |
| `FakeBackend` in `hocuspocus/test/people.ts` | the backend | the host's tests |
| `frontend/src/lib/workspace/hocuspocus-service.harness.ts` | the host | the browser's tests |
| `frontend/src/lib/wsfs/judging-server.harness.ts` | the backend | the browser's tests |

Between the backend and the host, the *shapes* of messages are pinned. The backend writes down its own account of them in `hocuspocus/test/backend-shapes.json`, and a test fails when that is out of date. The host's tests hold both the real host and their fake backend to that file:

```snippet
file: hocuspocus/test/shapes.test.ts
from: * What this service sends the backend and reads from it is written twice
to: import assert
```

Two things are **not** pinned:

- **Behavior.** A shapes file says that a store carries a `loader`. It doesn't say that the backend refuses the wrong one. If the backend's judgment changed, `FakeBackend` would go on judging the old way.
- **The browser's two stand-ins.** No shapes file covers them. Their types come from the client that is generated from the backend's OpenAPI, so a renamed field breaks the build. A changed rule doesn't.

What finds a stand-in that has drifted is the next two layers.

## The seam: the real host with the real backend

`hocuspocus/seam/seam.mjs` runs both programs with a real Postgres, and kills both at random. Its pages are small, but they join with the same provider that browsers use:

```snippet
file: hocuspocus/seam/seam.mjs
from: * It fails, with what was wrong, unless at the end of every round
to: */
```

This is the best evidence per minute that there is. CI runs one round of each of three seeds. By hand, give it more:

```run
cd hocuspocus && SEAM_SEED=7 SEAM_ROUNDS=10 node seam/seam.mjs   # needs poetry, and a Postgres it may make a database in
```

## A real browser

The scripts in `e2e/browser` drive Chrome against a running stack. These are the ones about syncing:

| Script | What it does to the app |
|---|---|
| `snapshots-exact` | Three classmates type at random, are cut off now and then, and run the file. Each page records what its editor drew, and each run's snapshot is compared with what was on screen in that millisecond. |
| `host-away` | Stops and starts the containers while two people type: the host, the backend, both, one person's network. |
| `outside-writes` | Writes the file whole while people type, with the host up, stopped, and killed just after. |
| `page-knows` | A dozen moments in which a page could be wrong about what a file is at, Stop during a waiting write among them. |
| `service-away`, `stalled-saves` | One browser's connections cut in different ways, and a tab closed right after a key. |
| `backup`, `incomplete` | An older database put back under open pages. |
| `restore-while-typing` | An older version put back from History while two others type. |
| `host-owes` | The host starts with a file it owes something, and with no backend. |
| `storm` | People click and type everywhere, as fast as the page lets them. |
| `big-files`, `save-cost` | Nothing breaks. They measure. |

If you run only one, run the first. It checks the property you asked for, "what one client could see at that moment", against what the editor drew.

Two of them can plant faults too, by changing the page's code as it is served. Each entry is a file, a piece of its code, and what to put there instead:

```snippet
file: e2e/browser/page-knows.mjs
from: // The page doesn't hear that the file has a document.
lines: 6
```

```run
DEV_ID=tour SEED=2 SECONDS=180 node e2e/browser/snapshots-exact.mjs
DEV_ID=tour ONLY=snapshot node e2e/browser/page-knows.mjs                  # passes
DEV_ID=tour ONLY=snapshot FAULT=snapshot node e2e/browser/page-knows.mjs   # and now it must not
```

[e2e/README.md](e2e/README.md) says what each needs and prints. Several stop containers, and three pages with their kernels take about 3 GB.

## What CI runs, and what it doesn't

On every push, `.github/workflows/test.yml` runs the backend's suite against a real Postgres and the seam script after it, pyright, the host's types and tests, the browser's types and tests, and the check that this guide's quotes are in the code. `deploy.yml` makes a whole production deployment on a throwaway machine, loses it, and restores it from a backup.

**CI does not run:**

- any browser script. Whether two real browsers agree is known only from the last time somebody ran one;
- more random histories than the few above;
- anything that needs a real model;
- anything with many people at once. The most that type together in any of these tests is a handful, on one machine. How a class of sixty behaves is reasoned, not measured.

## How to use this if you have an hour

1. Run the seam script with a seed of your own.
2. Run `snapshots-exact` for three minutes.
3. Pick one line of code in chapters 4 to 8 that looks unnecessary, take it out, and run the tests that its rule in SYNCING.md names. If nothing fails, you have found something worth asking about.
