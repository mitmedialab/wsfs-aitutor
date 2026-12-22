# The backend

FastAPI, SQLModel and Postgres. The [root README](../README.md) says how to
run the whole app; this page is about the backend's tests and its migrations.

## Tests

Write the test with the change, and run it while you work. At half a second
a run, there is no reason to leave it until the end. A test named as the rule
it checks (`test_a_launch_never_changes_a_role`) is also the best
documentation that rule will get.

Tests live in a `__tests__/` directory beside the code they check, and every
`.py` file there is collected (`python_files` in `pyproject.toml`). Shared
helpers sit beside them in files with no `test_*` functions, such as
`fixture.py`. A new `__tests__/` directory needs an empty `__init__.py`, so
that test modules with the same file name don't collide.

### While you work: the warm server

```bash
./backend/cli/quicktest.sh backend/routes/__tests__/auth.py::test_a_live_session_is_renewed   # one test
./backend/cli/quicktest.sh backend/routes/__tests__/auth.py -x -k refresh   # a file; any pytest flags
./backend/cli/quicktest.sh                                                  # everything
./backend/cli/quicktest.sh --status | --stop | --restart | --log-path
./backend/cli/quicktest.sh --debug <test>    # waits for a debugger (debugpy) to attach
```

Paths may be relative to wherever you are. The server keeps the app imported
and forks a fresh process for every run, so nothing carries over from one run
to the next. The first run starts the server, which takes about 8 seconds.
After that, one test takes about half a second. Saving a backend file
re-imports the app in the background, which takes about a second.
[quicktest/server.py](quicktest/server.py) explains how.

It needs Docker and the backend's venv, `backend/.venv`. Make the venv once:

```bash
(cd backend && POETRY_VIRTUALENVS_IN_PROJECT=true poetry install --with test)
```

**What a run sees.** The server pins these before the app loads
`backend/.env`, so nothing in that file can send a test anywhere real:

- **The database** is an empty one called `quicktest`, recreated for every
  run. It lives in this checkout's dev database container: `wsfs-aitutor-db`,
  or `wsfs-aitutor-db-<DEV_ID>` in a worktree or with `DEV_ID` set (see
  `cli/instance.sh`). The server starts that container if it is down. Your dev
  data, in the other databases there, is never touched. The server checks
  Postgres's system identifier before it drops anything, so an address that
  leads to any other Postgres is refused.
- **No LLM key**, whatever `.env` or your shell says. A test never calls a
  real model.
- **`ENVIRONMENT=test`**, as `cli/test.sh` sets it.
- **Blobs** go to `backend/blobs/`, and collaboration is `none`, unless the
  shell that starts the server sets `BLOB_S3_BUCKET` or `COLLABORATION` on
  purpose.

Beyond that, the server keeps the environment of the command that started it.
Run `--restart` after changing it. It restarts by itself when `.env`,
`poetry.lock` or `quicktest/` changes, and stops after an hour with nothing to
do. Each checkout and each `DEV_ID` gets a server of its own.

`print` output appears as the test runs, and is also kept with each test
(pytest's `--capture=tee-sys`). Pass `-s` or your own `--capture=` to change
that.

### In the editor

[dev/vscode-backend-tests](../dev/vscode-backend-tests/README.md) is a VS Code
/ VSCodium extension for the same server. It lists every test in the Testing
view, puts a ▶ beside each one, and shows failures at the line that failed. It
can also debug a test with breakpoints. To install it:

```bash
cd dev/vscode-backend-tests
npm install
npm run install-extension
```

Then run _Developer: Reload Window_.

### Before you push: the full run

```bash
./backend/cli/test.sh
```

This builds a fresh test image and database in containers of their own, and
runs everything there. It is the most faithful run, and the one to trust
before pushing: about five and a half minutes for the whole suite. It exits
with pytest's status, and passes any arguments on to pytest
(`./backend/cli/test.sh -x -k refresh`). In a worktree, its containers carry
the worktree's id, so worktrees can run it at the same time; two runs in one
checkout can't. The warm server wins on one test, about half a second against
about 18, and that is the run you repeat while you work.

### The type check

```bash
(cd backend && poetry run pyright -p ../pyrightconfig.json)
```

CI runs this too (`backend-types` in `.github/workflows/test.yml`), and fails
on any error. It checks the whole backend, tests included, against the venv,
in about fifteen seconds; it needs `node` on the PATH. pyright is pinned in the
`test` group of `pyproject.toml`, so the venv's is CI's. Fix what it finds
rather than silencing it. Where a library's own types are wrong, an ignore
naming its rule on that line (`# pyright: ignore[reportArgumentType]`), with a
comment saying why, is the exception.

## Migrations

The tables are the models under `database/models/` (and `wsfs/models.py`,
`llms/tutor/models.py`, `lti/models.py`, all imported by
`database/models/all.py`). Alembic's migrations, in `alembic/versions/`, build
them; the backend runs `alembic upgrade head` every time it starts.

**The history starts at `initial`,** which builds every table at once, with
the one row `wsfs_rooms_generation` starts with. The migrations written while
the app was being built were squashed into it before its first release (last
on 2026-12-22).

**To change a table,** change its model, then run:

```bash
./backend/cli/generate-migration.sh --message "what is now true"
```

It stops this checkout's stack, starts its database alone, and has alembic
autogenerate the new revision into `alembic/versions/` by comparing the
models with that database. The database must be at head, as any `./dev.sh`
since the last migration leaves it. Read the revision before committing: rename the file and
its `revision` to a word or two that say what it does, as `initial` does, and
add by hand what autogenerate cannot see, such as rows to insert or rewrite, a
check constraint changed in place, or a type to drop on the way down.
`database/__tests__/migrations.py` upgrades an empty database to head, asks
`alembic check` whether the models hold anything it lacks, and takes it down
to nothing and up again. A migration that rewrites stored rows also gets a
test there of its own.

**A dev database made before `initial`** stops the backend at start with
`Can't locate revision identified by '...'`: its revision is one alembic no
longer has. Start it again empty. `./dev.sh down`, then remove
`backend/docker/.local_db/`, or, with `AI_TUTOR_DB_DATA=ai_tutor_db` (the
devcontainer sets it), the stack's volume: `docker volume rm
wsfs-aitutor_ai_tutor_db`, or `wsfs-aitutor-<id>_ai_tutor_db` for a stack with
an id (`cli/instance.sh`). The next `./dev.sh` makes the tables and seeds the
people again.
