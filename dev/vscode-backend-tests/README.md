# Backend tests (warm pytest)

A local VS Code / VSCodium extension. It lists the backend's tests in the
Testing view and puts a ▶ beside every `test_*` in `backend/**/__tests__/*.py`.
Runs go to the warm pytest server in [backend/quicktest](../../backend/quicktest/server.py),
so once the server is up a single test takes about half a second. The server,
and what it promises about the database and keys a test sees, are described in
[backend/README.md](../../backend/README.md).

- **Discovery** is static: a module-level `def test_*` or `async def test_*` is a
  test. The tree appears before any server starts, and follows the file as you
  type.
- **Results** show in place. A failure is shown at the line in the test that
  led to it, with the full pytest traceback. A test file that does not import
  marks each of its tests as errored, at the bad line.
- **Output** from pytest streams into the Test Results panel as it happens,
  `print` included, and is attached to the test that was running: select a
  test in Test Results to see only its output. A failure's peek shows the
  traceback followed by what the test printed and logged.
- **Debug** (right-click the ▶, or the Testing view's Debug button) runs the
  same test with the Python debugger attached before pytest starts, so
  breakpoints in the test and in the app's code are hit. Needs the Python
  Debugger extension (`ms-python.debugpy`); its own copy of debugpy is used
  when the backend's venv has none. Stopping the debugger stops the run.
- **Cancel** (■) kills the run on the server.
- **Commands:** _Backend tests: Restart the warm test server_ and _Backend tests:
  Show the warm test server's log_.

## Install

The server runs in the backend's venv, `backend/.venv`. Make it once, if you
haven't (the dev container sets `POETRY_VIRTUALENVS_IN_PROJECT` already):

```bash
(cd backend && POETRY_VIRTUALENVS_IN_PROJECT=true poetry install --with test)
```

Then build and install the extension:

```bash
cd dev/vscode-backend-tests
npm install
npm run install-extension   # builds, packages backend-tests.vsix, installs it
```

Then run _Developer: Reload Window_. `install.sh` looks for the editor's
command line (`code`, `codium`, `cursor`, or a remote server's `remote-cli`);
`EDITOR_CLI=/path/to/cli` names it outright. If it finds none, install
`backend-tests.vsix` from the Extensions view (… → Install from VSIX).

After changing `src/extension.ts`, run `npm run install-extension` again and
reload. `npm run check` type-checks it.
