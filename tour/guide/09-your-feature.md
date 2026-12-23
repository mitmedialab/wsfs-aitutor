# Your first feature, end to end: a new tutor tool
<!-- nav: Add a feature -->

This chapter is a feature done properly, on a branch you can merge and try: **`example/find-definition`**. It gives the tutor a server tool, `find_definition(name)`, that answers where a Python function or class is defined. It is small, but it goes through every step a real change does: the code, the model-facing description, the test, the docs, a way to watch it work in the app, and the commit.

```run
git switch -c try-find-definition main            # a branch of your own to try it on
git merge origin/example/find-definition
git diff main --stat                              # four files
```

The branch was cut from an older `main`, before this tour was in it. That's why you merge it into today's rather than switch to it.

## 1. Find where it belongs

[TUTOR.md](TUTOR.md#adding-a-tool) says it in one paragraph: a tool belongs to a **kit**. A server tool is a function from the call's input to `{"ok", "text"}`, and `briefing.py` binds it to the question. A tool that reads the student's workspace belongs with the other reads in `backend/llms/tutor/workspace.py`, so the nearest neighbor to copy is `search_files`.

## 2. Describe it to the model

The description is the tool's whole interface to the model. Say what it does and what it answers, not how to teach with it; teaching is the course's `TUTOR.md`.

```branch-diff
branch: example/find-definition
file: backend/llms/tutor/workspace.py
```

That diff has all three parts:

- **The `Tool`**, added to `TOOLS` beside `search_files`.
- **The method on `TutorView`**. It starts with `_may_read()` like every read, uses `all_files()` (the snapshot the question was asked at, the tutor's folders included) and `text(file)`, and answers through `_ok` and `_refuse`.
- **The binding** in `server_tools`, plus its name in `SERVER_TOOLS`, which marks it as carried out on the server.

Nothing else is needed for the model to be offered it. `workspace.kit(...)` offers every tool in `TOOLS` except the change tools when changes are off.

## 3. Test it the way its neighbors are tested

`workspace_tools.py` makes files the way a client does, through the transactions route, takes a snapshot, and reads through a `TutorView` bound to that question. The new test sits right after the search test it copies:

```branch-diff
branch: example/find-definition
file: backend/llms/tutor/__tests__/workspace_tools.py
```

One existing test fails without a change, and that's the point of it. `briefing.py`'s tests pin exactly which tools a question about code is offered, so a new one has to be added on purpose:

```branch-diff
branch: example/find-definition
file: backend/llms/tutor/__tests__/briefing.py
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/workspace_tools.py -k definition
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/briefing.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/                 # the whole tutor package
```

## 4. Docs, in the same commit

The repository's rule (from [CLAUDE.md](CLAUDE.md#changing-things)) is that docs change in the same commit as the code they describe. TUTOR.md has the table of tools:

```branch-diff
branch: example/find-definition
file: TUTOR.md
```

## 5. Watch it work in the app

You don't need a real model to see the tool run. The stand-in already has a scenario for it. On `main` the tool isn't offered, so the stand-in skips the call. With the branch merged it makes it:

```snippet
file: tour/stand-in-model/script.json
from: "example": "Where is average defined?"
to: ]
```

The dev backend runs from an image built from your checkout when the stack starts (`up --build`). So after merging, restart the stack, then open the lab and ask:

```run
tour/demo.sh down && tour/demo.sh up
tour/demo.sh state student        # open the link, then ask: Where is average defined?
```

The tool shows in the answer as a step with its result, exactly like `read_file` in the tutor chapter. To check it against a real model, run `./dev.sh` (not the tour's stack) with a real `CLAUDE_API_KEY` in `backend/.env` and ask the same question.

## 6. Before you push

```run
./backend/cli/test.sh -q                         # the backend's whole suite, in containers of its own
(cd frontend && npm run check && npm test)        # types and the frontend's tests, if you touched it
git commit                                        # the hook runs scripts/scan.sh: keys, tokens, personal data
```

Two rules from [CLAUDE.md](CLAUDE.md) worth knowing early. First, a commit's subject is a sentence that says what is now true, for example: *The tutor can find where a Python name is defined*. Second, never bypass the hook. If the scan flags something safe, add a line to `scripts/scan-allow.txt` saying why.

## The same shape, for other kinds of change

| You want to… | Start at | Copy | Test with |
| --- | --- | --- | --- |
| a browser tool (acts on the student's screen) | `TOOLS` in a kit, no server function; carry it out in `frontend/src/lib/tutor/tools.ts` | `show_lines` in `code.svelte.ts` | its `declare namespace carryOutOnCode` table |
| a new setting | a field on `ActivitySettings` or `CourseSettings` in `backend/routes/settings_files.py` | `peer_to_peer` | `backend/routes/__tests__/settings_files.py` |
| a new file format with its own editor | `frontend/src/lib/documents/README.md` ("how to add a new format") | `frontend/src/lib/editors/reading/` | the editor's snippet tests, and a two-tab e2e like `cards.mjs` |
| a new admin action | a panel in `frontend/src/routes/(admin)/admin/panels/` and its catalog entry | `CreateCourse.svelte` | the route's test, and `course-roles.mjs` |
| a schema change | the SQLModel class, then `./backend/cli/generate-migration.sh --message "..."` | the latest file in `backend/alembic/versions/` | `backend/database/__tests__/migrations.py`: up from empty, `alembic check` against the models, down and up again |
| a new language that runs in the browser | the C/C++ kernel, `frontend/src/lib/kernels/cpp/CppKernel.ts`, which picks a toolchain by extension | Go (below) | a kernel e2e like `e2e/browser/run-go.mjs`, and one in a workspace like `run-go-in-workspace.mjs` |

Three of these were done this way, each on a branch of its own, then merged into `main` once their tests passed: Go, a linear-algebra editor, and Rust with crates. A merge keeps a branch's commits in `main`'s history, so each diff below is a range of `main`'s commits, exactly what one change added. `git log --graph --oneline` shows where each branch left and rejoined.

### A bigger example: Go

[yaegi](https://github.com/traefik/yaegi), an interpreter for Go, is built to WebAssembly by the frontend's build. The worker that runs a compiled C++ program runs it, so the terminal, input, Stop and the files a program writes come for free. The whole change is one commit. This is where it hooks into the kernel:

```commit-diff
commits: 82fc472..bed2889
file: frontend/src/lib/kernels/cpp/CppKernel.ts
```

To try it, open `http://localhost:5173/`, make a `.go` file, and press Run. The first start of a frontend builds the interpreter (and fetches Go 1.22 the first time). Its tests, from the repository's root:

```run
APP=http://localhost:5173 node e2e/browser/run-go.mjs                        # the kernel, case by case
DEV_ID=tour APP=http://localhost:5173 node e2e/browser/run-go-in-workspace.mjs # a .go file, Run, the terminal
```

The details, and what Go can't do here (it's interpreted, and has only the standard library), are in `frontend/src/lib/kernels/go/README.md`.

### A new editor: linear algebra

A `.matrix` file opens as a 2x2 matrix drawn as what it does to the plane. The grid bends, and you drag the tips of î and ĵ to change it. It shows det, eigenvectors and where vectors land, with the NumPy code that checks each number beside it. It follows "A new format" in `frontend/src/lib/documents/README.md` step by step, so it is a good model for an editor of your own:

- `linear.ts` has the mathematics, with tests at the bottom of the file.
- `format.ts` defines the file: what is text, and what the tutor is told.
- `MatrixView.svelte` is the editor, with its own tests.
- One row in `VIEWS` registers it:

```commit-diff
commits: 82fc472..15e8b74
file: frontend/src/lib/documents/views.ts
```

On the server, it is one name in `backend/routes/editors.py` and one paragraph in `backend/llms/tutor/document.py`, which tells the tutor how to read the file. To try it, make `shear.matrix` in the lab. Its test:

```run
DEV_ID=tour APP=http://localhost:5173 node e2e/browser/matrix.mjs   # two tabs: drag, type, both at once
```

### Rust, and its crates

This is rustc itself, built to WebAssembly by [rust-playground-inbrowser](https://github.com/ryancbuckley/rust-playground-inbrowser), downloaded at build time and checked against pinned hashes. It runs through the same terminal path as C++ and Go:

```commit-diff
commits: bed2889..988887e
file: frontend/src/lib/kernels/cpp/CppKernel.ts
```

The first time it ran in a browser, two things turned up that only a browser shows. The dev server sends a `.gz` file already unzipped, so the worker now looks at the first bytes before unzipping (`unzipped` in `toolchain.worker.ts`). And a prompt printed with `print!` showed twice until Rust held back an unfinished line, as the C++ worker does (the `line` and `flush` above).

Programs can use the 351 crates play.rust-lang.org offers (`rand`, `serde`, `regex`, `itertools`, …), prebuilt by the same project. A page fetches only the ones a program names:

```commit-diff
commits: 3db4045..8a3af58
file: frontend/src/lib/kernels/rust/toolchain.worker.ts
```

Its tests:

```run
APP=http://localhost:5173 node e2e/browser/run-rust.mjs                         # 17 checks: std, modules, stdin, errors, Stop, crates
DEV_ID=tour APP=http://localhost:5173 node e2e/browser/run-rust-in-workspace.mjs  # a two-file crate using rand, from the Run button
```

The Rust book's guessing game is written for `rand` 0.8, which is here as `rand_0_8_8`: put `extern crate rand_0_8_8 as rand;` at the top and the book's code works. The rest, timings included, is in `frontend/src/lib/kernels/rust/README.md`.
