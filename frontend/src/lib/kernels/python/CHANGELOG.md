# Changelog

`release/` is consumed as a git subrepo rather than by version, so breaking
changes are listed here rather than signaled by a version bump.

## Unreleased

### Changed

- **Matplotlib is loaded only when something could want it.** It used to be
  loaded into every kernel as it started: 12 MB of the 18 a first run
  downloaded, and most of what starting a kernel computes. Now a kernel looks
  at the `.py` and `.ipynb` files under its root as it starts, and again with
  the code of each run, and loads matplotlib when any of them names it, one
  of the names its patch defines (`plt`, `Image`, ...) or numpy, or imports
  anything that is neither Python's own nor in the workspace
  (`needs_matplotlib.py`). A program that ran before runs as before. One that
  only builds the name of a package as it runs, as in
  `__import__("num" + "py")`, no longer finds numpy there.

- **`open(path, "w")` is one `put`, when the file is closed.** The host used to
  be told of an empty file first. It could take that and refuse the text, or answer
  it late, and then had an empty file. A file opened so and not written to is still
  put, empty. `os.truncate` still puts at once, unless the program is writing the file.
- **`FileSystem.Put` is handed what the program had read** of the file last, or
  put there last (`madeFrom`), or `null` if there was no such file. So a host whose files
  others change too can tell what a write was made from. For what replaces a file without
  reading it (`open(path, "w")`, `os.truncate`, `os.replace`) it is what the run last
  read or wrote there, and what the file says now only if it never did.
  **`FileSystem.Delete` is handed the same,** or nothing.
- **A run without a `path` goes on from the last,** as a notebook's cell does: it knows what
  that had read. One with a `path` begins knowing nothing of the files.
- **A file that is open twice is one file.** Each open file had a copy of its own, so of
  two that added to it the second undid the first, and what was flushed was not there to
  be read. A program that has it open and reads it after the host's has changed still
  writes on what it had read.
- **What was deleted, or replaced, while the program had it open stays so.** Closing it
  made it anew.
- **`os.replace` (and `os.rename`) over a file** puts the contents there and deletes the
  source. The host was asked to move one file over another.
- **`os.fsync` puts.**
- **A file that a program leaves open is written when the program ends,** as by
  Python itself (`close_files.py`). It never was, since the kernel's Python goes
  on. Not after Stop. That goes for what Python still holds unflushed too.
- **A refused `put`, `move` or `delete` says why.** Python is told by a number that
  has no room for a reason, so the message of the host's error is printed to
  `stderr` as well. So does a file that can't be read.
- **Only a 404, or nothing answered, means that there is no such file.** Whatever else
  `get` or `listDirectory` answers or throws raises an I/O error (`EIO`, an `OSError`).
  `stat` used to say "no such file" for all of it, and a program that asked whether its
  file was there began it anew. Now the file is there, and its size is -1. Reading
  raised a `PermissionError`.
- **A kernel that can't start says so,** whether Pyodide fails to start or the worker
  itself can't be loaded. `ready` rejects, and a run ends with a
  `KernelError`. It used to wait for ever. A run that is stopped before Python has
  started ends at once, and `dispose` calls `onStop`.
- **`Environment.onStop` is required.** `Kernel.Environment()` fills it in. It is
  called once more as a stopped run ends.

### Added

- **`FileSystem.Read.look`,** which says whether there is anything at a path and
  whether that is a directory. Python asks it of every name in a folder that it lists,
  and lists folders to import anything, so a host whose files can fail to be read
  should answer it from what it knows without reading.
- **`isBroken`,** whether a kernel is known never to run anything more.
- **`Environment.onStop`,** called when a run is stopped, for a host whose answer to
  a blocked call isn't wanted any more.

### Fixed

- **`file.truncate()` cuts the file that is being written.** It cut what the host had,
  put that at once, and left the open file as long as it was: `f.seek(0)`, a shorter
  text and `f.truncate()` left the old end behind the new text. It is put with the rest
  as the file is closed.
- **A run writes no `__init__.py`.** Putting a folder on `sys.path` wrote an
  empty `__init__.py` into it: the top of the filesystem, and every folder
  from the run file's up. The filesystem is the host's, so in an app it was
  the person's work that gained them. Imports don't need them: a folder
  without one is a namespace package, so `import folder.module` and
  `from folder import module` work as before, and so do a module beside the
  run file, a folder with an `__init__.py` of its own, a run file in a folder
  importing from the top, and the packages a run's imports install. One
  thing changes, for the better: a folder named like a module elsewhere on
  `sys.path` no longer hides it once a file in it has been run. A folder
  `statistics/`, run in, used to make `import statistics` the empty folder
  rather than the standard library's.

- **Interactive and animated matplotlib works.** Code written for a desktop
  window -- `plt.ion()`, `plt.show(block=False)`, then a loop of
  `fig.canvas.draw_idle()` / `flush_events()` / `plt.pause(t)` redrawing one
  figure (a problem set's `visualization.py`) -- used to fail with
  `show() got an unexpected keyword argument 'block'`, and even without that,
  `show()` closed the figure the loop went on drawing into and `pause` never
  drew anything. Now:
  - every figure is one display, sent with a `display_id`; drawing it again
    sends an update for that display, so an animation is one image that
    changes. Hosts opt in with the new `on.update(output, index)` callback of
    `Kernel.run` (see below); `Output.displayId(output)` reads the id.
  - `show()` takes `block` and any other arguments. A blocking show (the
    default outside interactive mode) draws the open figures and then closes
    them, as closing the window does on a desktop -- so `plot; show; plot;
    show` still gives two separate plots. A non-blocking one leaves them open.
  - `plt.pause(t)` sends what changed, at most 10 times a second, and sleeps
    for the rest of `t`; a figure the program has just drawn itself
    (`canvas.draw()`, `draw_idle()`) is sent from the canvas rather than
    rendered a second time; `plt.close(fig)` draws a figure's last frame if
    the throttle skipped it.
  - at the end of a run, figures that changed since they were last drawn are
    drawn once more (even if the run raised), and all figures are closed and
    interactive mode turned off, so a pooled kernel's next run starts clean.
  - a figure shown twice without changing is not sent twice.
  - the patch runs in a namespace of its own instead of the program's, so a
    program that assigns `time`, `max`, `io`, ... can no longer break
    plotting for itself and for later runs of a pooled kernel. The names it
    used to leave behind there (`plt`, `matplotlib`, `io`, `base64`, `Image`,
    `animation`, `FuncAnimation`) are still set, since programs may have come
    to rely on them.

  A program that only plots and calls `plt.show()` produces the same images
  as before, byte for byte, with these exceptions, all of them cases where
  the old behavior was not what a desktop does:
  - `plt.show()` shows EVERY open figure, in the order they were created; it
    used to show (and close) only the current one.
  - `plt.show()` with nothing open shows nothing; it used to emit an empty
    white image. The same goes for calling it again after drawing into the
    axes of a figure that an earlier `show()` already closed.
  - with `plt.ion()` on, `show()` no longer closes the figure, so further
    plotting goes into the same figure and updates its image, as it would in
    a window; it used to start a new image each time.
  - figures a run leaves open are closed when it ends rather than carried
    into the next run of the same kernel.

  A host that does not pass `on.update` keeps working: updates arrive through
  `on.output` as new images, and the kernel then sends an animation as a
  snapshot every couple of seconds plus its last frame instead of every frame.

- **Stop shuts the worker down when the interrupt does not take.** The
  interrupt buffer is checked between bytecodes, so it stops most programs at
  once -- but a program suspended in Pyodide's event loop, which is where
  `time.sleep` waits in browsers with promise integration, has the interrupt
  raised and swallowed in there and keeps running, and so does anything blocked
  in a C call. A job's `interrupt()` now terminates the worker if the run has
  not ended within a second; the run ends with a `Stopped` error output and the
  kernel cannot be used again (`kill()` does the same on demand).

- **A printing loop no longer crashes the page, so Stop can stop it.** The
  worker posted one message per line of stdout, and a tight `while True:
  print(...)` produces a quarter of a million of them a second; the tab died
  before Stop could be pressed. The page now acknowledges what it has drawn
  from its animation frame, and the worker posts each line at once until too
  many batches are unacknowledged, then holds the rest for the next frame -- so
  a flood costs one message per frame, while a program that prints a line a
  second sees no delay. A run is also capped at 5,000 lines; the rest are
  counted and reported as the run's last line while the program keeps going.
  Output is `outputs` (a list) rather than `output` now, and a host handling
  worker messages itself must acknowledge each with a `shown` request, or the
  worker holds lines beyond its allowance until the run ends.

- **Output without a trailing newline is no longer lost.** Python's `sys.stdout`
  is line-buffered and the kernel hands lines on one at a time, so
  `print("abc", end=" ")` showed nothing when the program ended -- and, the
  kernel being pooled, the text was glued onto the first line of the next run
  instead. A run now flushes Python's stdout and the pending line when it
  finishes, ahead of any traceback.

### Breaking

- **A run no longer displays the value of its last expression.** `runPythonAsync`
  returns it -- pyodide's `last_expr` mode, as a REPL or notebook cell would --
  and that value used to be emitted as an `execute_result`. It is now discarded,
  because what this kernel runs is a FILE: `python thing.py` prints what the
  program asked to print, and a file ending in `x + 3` printing `42` while the
  same expression a line earlier prints nothing reads as a bug, not a feature.
  `print()` (a `stream` output), matplotlib figures (pushed explicitly by
  `patch_matplotlib.py`) and errors are all unaffected -- none of them ever came
  back through the return value. Consumers that WANT cell semantics want
  `python-notebook-suede`, which is unchanged.

- **`Environment["fs"]` is now a `HostFileSystem`.** Every method may return a
  promise; the worker stays blocked until it settles. Filesystems built with
  `Kernel.ReadWriteFileSystem` and friends need no changes.
- **`SyncFileSystem` requires `stat`.** A hand-written filesystem object must
  add it. Those built with the `fs.*` helpers get one derived from `get`, which
  reads the whole file — see the README on why you want a real one.
- **File contents are `string | Uint8Array`.** `get` may answer with either.
  What Python writes reaches `put` as a string when it is valid UTF-8 and as
  bytes when it is not, so text files stay text. Pass `binary: true` to always
  receive bytes.
- **`assetURL({ path })` returns a promise**, because it now reads through the
  filesystem. The `{ value, ... }` overloads are still synchronous.

### Added

- `indexURL` on `Environment`, for serving Pyodide from somewhere other than the
  jsDelivr CDN.
- Optional `stat` on the read side of the filesystem helpers.

### Fixed

- Binary files survive the bridge intact; text is decoded as UTF-8 end to end,
  including what Python prints to stdout.
- `os.path.getsize` reports bytes rather than characters, and reports what an
  open file holds rather than what was last stored.
- Reading a file no longer writes it back on close.
- A host filesystem that throws or rejects reaches Python as an `OSError`
  instead of hanging the worker.
- Disposing an idle kernel no longer throws.
- `Run.Job.interrupt()` interrupts the run it belongs to.
