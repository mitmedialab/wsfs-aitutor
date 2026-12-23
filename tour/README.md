# The contributor's tour

A guide to this codebase for someone about to change it. Each chapter shows a
student, a teacher or the platform admin using the app, recorded against a
real stack, then follows the click into the code, quoted from the files as
they are. Every demo comes with the command that puts you in the same place,
and every test it names with the line that runs it.

```bash
tour/demo.sh up               # the app at http://localhost:5173, with the stand-in model and Y-Sweet
tour/demo.sh state            # the places you can drop into; `state student` prints a sign-in link
tour/demo.sh build            # the guide, into tour/dist/index.html (needs the recordings: below)
tour/demo.sh pdf              # the same in black and white, tour/dist/a-tour-of-wsfs-aitutor.pdf
tour/demo.sh down
```

## What is here

| Path | What |
| --- | --- |
| `demo.sh` | starts and stops the tour's stack (`./dev.sh --id tour`), puts people in states, records, builds |
| `stand-in-model/server.py` | the Anthropic Messages API, streaming and tool calls, answered from `script.json`: no key, no cost, the same answer every time. It plays the decider too, the fast model asked what each question will need |
| `stand-in-model/compose.yml` | laid over the dev stack (`DEV_COMPOSE_OVERRIDE`, read by `backend/cli/dev.sh`) to point the backend at the stand-in |
| `lib/` | calling the API from Node as anybody (`api.mjs`, through `/backend/dev/session`); the tour's course, lab and teacher (`world.mjs`) |
| `states/` | one script per place to drop into: a fresh student, one with tutor notes and their teacher, the teacher, the admin |
| `record/` | one Playwright script per video, on `stage.mjs` (a drawn pointer, captions, moves slow enough to follow) |
| `guide/` | the chapters: Markdown with `snippet`, `run`, `video` and `branch-diff` blocks (`build/build.mjs` says what each takes) |
| `build/` | the build: Shiki highlighting, snippets read from the repository at build time; how it prints is `@media print` in `page.html`, and `pdf.mjs` prints it |

The worked example in the "Add a feature" chapter is the branch
`example/find-definition`.

## The stand-in model

The backend's Claude provider talks to it because the tour's stack sets
`ANTHROPIC_BASE_URL` (and a placeholder `CLAUDE_API_KEY`, since the provider
offers its models only when one is set). Nothing in `backend/.env` is read or
changed. A question is matched against each scenario's `when` (a regular
expression), and each model turn plays the scenario's next round: some words,
at most one tool call. A tool the question was not offered is skipped. The
script is read again on every request, so add a scenario and ask it.

## Recording

The videos are not in git (`.gitignore`): record them against the tour's stack.

```bash
cd tour && npm install        # Shiki and marked, for the build
for one in record/*.mjs; do [ "$(basename "$one")" = stage.mjs ] || node "$one"; done
```

Each writes `tour/videos/<name>.webm`; one with two people writes a video
each and `<name>.json`, saying when each began, and the build puts them side
by side (ffmpeg). Let vite finish optimizing dependencies first (open the app
once and run a file), or a recording may catch the page reloading.

## If the tour's database is from before the migrations changed

`TOUR_ID=tour2 tour/demo.sh up` starts the same tour under another name, with a
new, empty database, and leaves the old one alone. Give the other `demo.sh`
commands the same `TOUR_ID`, and the guide's commands `DEV_ID=tour2`.

## If the tour's stack was first started without Y-Sweet

The backend refuses to start under another collaboration service than the
database's rooms were made in (COLLABORATION.md, "Changing service"). For the
tour's own database, reset its rooms once:

```bash
DEV_ID=tour AI_TUTOR_DB_DATA=ai_tutor_db bash -c 'source backend/cli/instance.sh &&
  COLLABORATION=none docker compose -f backend/docker/dev.compose.yml run --rm app \
  python -m wsfs.collaboration.generation reset'
```
