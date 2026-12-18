# The backend

FastAPI, SQLModel and Postgres. The [root README](../README.md) says how to
run the whole app; this page is about the backend's tests.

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
