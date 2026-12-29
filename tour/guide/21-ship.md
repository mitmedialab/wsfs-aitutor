# Proving it works, and shipping it
<!-- nav: Test and ship -->

## Which test, when

| You changed | Run | How long |
| --- | --- | --- |
| one backend function | `DEV_ID=tour ./backend/cli/quicktest.sh <file>::<test>` | about half a second, once warm |
| a backend package | `DEV_ID=tour ./backend/cli/quicktest.sh backend/<package>/` | seconds to a minute |
| anything in the backend, before you push | `./backend/cli/test.sh -q` | a few minutes, in containers of its own |
| one frontend module or component | `cd frontend && npx vitest run src/<path>` (add `-t <name>` for one test) | seconds |
| the documents' host | `cd hocuspocus && npm ci && npm run check && npm test` | under a minute |
| what the backend and the host say to each other | `cd hocuspocus && node seam/seam.mjs`: both of them, with a real Postgres ([The evidence](#evidence)) | half a minute |
| the frontend, before you push | `cd frontend && npm run check && npm test` | a couple of minutes |
| behavior in a real browser | `DEV_ID=tour node e2e/browser/<script>.mjs` with the stack up | 10 seconds to a few minutes |
| anything that this guide quotes | `cd tour && npm ci && npm run check` | seconds; names any snippet that no longer matches |

CI runs all of these on every push but the browser scripts, which are yours to run ([The evidence](#evidence)).

Don't run `test.sh` while a browser script runs. Each `test.sh` run makes and removes a Docker network, and Chrome abandons page loads when that happens.

[e2e/README.md](e2e/README.md) lists what each browser script checks. The ones with two tabs typing at once (`cards`, `beat`, `notebook`, `board-text`, `molecule`, `storm`, …) go through the documents' host, which every stack runs, the tour's too.

## Shipping

Production is one machine with Docker: the backend, the documents' host, Postgres and Caddy (TLS, the static frontend, the security headers). Run one backend and one documents' host, never two of either. [DEPLOY.md](DEPLOY.md) is the runbook, and its scripts are what it says to run. An update is:

```snippet
file: DEPLOY.md
from: ## Updating
to: (`backend/utils/frontend.py`).
```

Why the documents' host is replaced before the backend is in [Running it](#operating). Migrations run when the new backend starts. The deploy waits until the new host has had an answer from the new backend, and for `/readyz`, which is 200 only when the database answers, a small write to it works, **and** its schema is at the migrations' head:

```snippet
file: backend/routes/health.py
from: @router.get("/readyz", include_in_schema=False)
to: ready = False
```

When something is wrong, [DEPLOY.md](DEPLOY.md#when-something-is-wrong) says where to look first. One entry is the workspace hold limits from the saving chapter. A wedged workspace answers 503 and the browser retries, instead of hanging every save behind it:

```snippet
file: DEPLOY.md
from: - **People are turned away with "busy" (503).**
to: which session holds it.
```

## How this guide is made, so you can change it

Everything is in `tour/`:

| Path | What |
| --- | --- |
| `tour/demo.sh` | `up`, `state`, `record`, `build`, `pdf`, `down` |
| `tour/stand-in-model/` | the scripted model, and the compose file that points the backend at it |
| `tour/lib/` | the world (course, lab, teacher), and calling the API from Node |
| `tour/states/` | one script per place you can drop into |
| `tour/record/` | one Playwright script per video, on a shared `Stage` (pointer, captions, slow moves) |
| `tour/guide/` | these chapters, in Markdown with `snippet`, `run`, `video`, `branch-diff` and `commit-diff` blocks |
| `tour/build/` | the build: Shiki for highlighting, every snippet read from the repository |

```run
tour/demo.sh record student-asks-the-tutor     # re-record one video (the stack must be up)
tour/demo.sh build                             # rebuild tour/dist/index.html
tour/demo.sh pdf                               # and as a black-and-white PDF, to read on paper
```

A snippet names its file and the text it starts and ends at, never line numbers. When code moves, the snippet follows it. When the text it quotes is gone, the build stops and names the chapter. Keeping the guide true is then part of changing the code, like keeping a test passing.
