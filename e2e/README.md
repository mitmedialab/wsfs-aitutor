# End-to-end harnesses

Two ways to exercise a running stack, because they answer different questions.

**`browser/`** drives real Chromium through the real app: the `/login` form, a
workspace opened by its link, the editor. It answers *does a person's session work* — and
it is the only thing that can catch a broken render, a blocked asset, or a
click that goes nowhere.

**`clients/`** runs many real `wsfs` clients — `connect()` from
`frontend/src/lib/wsfs`, with its outbox, sync loop, content cache
and retries — straight against the backend, with no browser. It answers *does
work survive*, at a concurrency no laptop could open browsers for. The
create-before-write bug fixed in `writes.ts` was found here, at 50 clients.

Neither replaces the other. A browser proves the app is usable; the clients
prove it is correct under load.

**Driving the app as an agent** is a third thing again, and has its own document:
[DRIVING-THE-APP.md](DRIVING-THE-APP.md). Where `browser/` reproduces what a
person does, `browser/agent.mjs` gets straight into one known workspace and uses
it — opens a file, runs Python in the real kernel, asks the tutor — so that a
coding agent can check its own work in the running app. Read it before writing
any new browser automation here; it is where the pyodide/CDN, shadow-DOM and
run-output traps are written down.

## Running the stack

One command, from the repo root — it starts both and interleaves their
output under a tag apiece:

```bash
./dev.sh
```

Or the two processes by hand, which is what it wraps:

```bash
./backend/cli/dev.sh            # backend :8001 + db :5556
cd frontend && npm run dev      # the app :5173 -- /, /app/, /login, /admin
```

## Many clients

```bash
# Make N users with real sessions and real workspaces. Everything that can go
# over HTTP does; the database is touched only for course enrollment, which only
# an admin's route does, and for joining the one shared workspace, which is one more
# user's (`loadtest-<run>-host`): a person has one work per activity. Their
# workspaces are in the seed's week-1-python activity, starter file and all;
# ACTIVITY=week-1-cpp (or any activity's slug) picks another.
cd backend && DB_HOST=localhost:5556 DB_USER=postgres DB_PASSWORD=postgres \
  DB_NAME=postgres .venv/bin/python ../e2e/clients/setup.py myrun 50 3 > /tmp/myrun.json

# 50 clients in their own workspaces, 8 writes each.
WRITES=8 frontend/node_modules/.bin/tsx e2e/clients/run.mts /tmp/myrun.json own 50

# The same, with 15% of requests dropped on the floor.
WRITES=8 FLAKY=0.15 frontend/node_modules/.bin/tsx e2e/clients/run.mts /tmp/myrun.json own 50

# Three people in ONE workspace.
WRITES=8 frontend/node_modules/.bin/tsx e2e/clients/run.mts /tmp/myrun.json shared 3

# TRACE=1 prints every /transactions and /initialize for any entry that was
# refused, in send-and-answer order. That is what found the create/write race.
```

What it asserts: every transaction is answered (nothing silently vanishes),
every file ends holding what was last written to it, and every client learns
about its work coming back through the stream.

Clean up afterwards — the users are all prefixed `loadtest-`:

```bash
./backend/cli/delete-people.sh 'loadtest-%'
```

## Real browsers

```bash
cd e2e && npm install          # playwright-core only; the browser is already cached
PEOPLE=2 node browser/usage.mjs           # sign in, type, reload, check it survived
SHARED=1 PEOPLE=3 node browser/usage.mjs  # three people in one workspace
```

It signs its own users in (`loadtest-usage-<run>-N@example.edu`) through the login
form and enrolls them itself; nothing has to be set up first. Each opens the
activity's workspace by its link (`ACTIVITY`, default `week-1-python`), and
with `SHARED=1` everyone after the first follows the first person's share link.

`BROWSER=webkit` runs any of these scripts in Safari's engine, given the app
over https ([how](DRIVING-THE-APP.md#smaller-things-worth-knowing)).

`browser/preservation.mjs` types known lines into a file under one hazard after
another (a reload, a closed tab, no network, saves refused), then checks that the editor,
and a fresh browser signed in as the same person, hold exactly those lines.

```bash
ROUNDS=3 node e2e/browser/preservation.mjs     # every hazard, three times; ONLY=reload,offline for some
```

`browser/restore-open-file.mjs` restores an earlier version of a file that is
open: the restored text is in the editor at once and on the server, and typing
goes on from it.
`browser/versions.mjs` looks at old versions of a Python file, a deck, a
whiteboard and a notebook: each is drawn in its own editor, read-only, and
compared with the file now and with the version before it; the comparison
follows what another tab types; the tutor goes on finding the file itself; and
looking changes nothing on the server. `ONLY=code,deck` runs some of them, and
`SHOTS=<folder>` keeps pictures.
`browser/switching.mjs` moves between files: a notebook keeps its kernel while
another file is in front, and keys typed into another file after drawing never
reach the whiteboard's shortcuts.

```bash
node e2e/browser/restore-open-file.mjs
node e2e/browser/versions.mjs
node e2e/browser/switching.mjs
```

Two scripts ask the tutor and print what it said, for somebody to read. Both
need a model key. `browser/images.mjs` uploads a picture, opens it and asks what
it shows. `browser/two-questions.mjs` asks twice in one sitting, so that the
second question's cache read can be looked up in `wsfs_chat_usage`.

```bash
EMAIL=you@example.edu IMAGE=/path/to/picture.png node e2e/browser/images.mjs
EMAIL=agent@example.edu node e2e/browser/two-questions.mjs
```

`browser/login.mjs` is the sign-in page of a development backend: it lists
the seeded people and has no password field; one click signs in as the seeded
admin; any other email signs in too and lands where `?route=` said, and the
workspace's account menu names them. A sign-in that names nowhere lands on the
courses; the site root then says who is signed in, offers the admin page to an
admin, and signs out.

```bash
node e2e/browser/login.mjs
```

`browser/course-roles.mjs` is roles: a role belongs to a course. The seed's
platform admin makes two courses and enrolls people through the admin page's own
panels. An instructor of one course, who is a student in the other, is offered
only the course and activity panels, sees only their course, and is refused
the other course's activities. An activity dated next week is open to them and
waits for students. They can follow a student's share link in an activity that
isn't peer-to-peer, and a classmate following the same link is turned away.
The student gets no admin page, and is told who it is for. Somebody on the staff of both courses has both
in their course picker. Opened without an activity, the workspace page lists
the instructor's two courses, with their role in each and "Manage" only where
they teach, and its activity link opens the workspace.

```bash
node e2e/browser/course-roles.mjs
SHOTS=/some/dir node e2e/browser/course-roles.mjs   # and keep screenshots
```

`browser/snapshot-on-screen.mjs` checks that a run, and a question, name the
code that was on screen while saves are still in flight (every write's answer
is held for `HOLD` ms), against the server's own reconstruction of what was
named. It enrolls its own user and calls no model:

```bash
HOLD=3000 node e2e/browser/snapshot-on-screen.mjs   # from the repo root
```

`browser/stalled-saves.mjs` drops every save for `OUTAGE` ms while the
student types and then stops, and checks the text reaches the server by
itself once the network is back -- the production stall where the last thing
a student typed sat in the outbox until their next keystroke:

```bash
OUTAGE=10000 WAIT=20000 node e2e/browser/stalled-saves.mjs
```

`browser/service-away.mjs` is the documents' host (`hocuspocus/`) going away
for one browser, whose websocket to `/collaboration` is cut: a tab closed right
after a key, the host and then the backend out of reach, the backend back well
before the service, a connection that stays open and carries nothing, a person
cut off while another writes the same file, and files of 1 and 5 MB. Each time a
browser that has never seen the file must find every line in it, once (for `big`,
the server and a second open tab must). `ONLY=` picks among `closing`, `cut`,
`pause`, `silent`, `elsewhere` and `big`:

All of it at once is some fifteen pages: on a machine with 8 GB run two or three
at a time, or tabs are killed for want of memory ("Page crashed").

```bash
node e2e/browser/service-away.mjs
ONLY=closing,cut node e2e/browser/service-away.mjs
```

`browser/host-away.mjs` stops the containers themselves while two classmates
type in one file: the documents' host restarted (`host`), stopped for 40 s
(`gone`), the backend restarted (`backend`), both stopped with the backend back
first (`both`), and one person with no network at all for 30 s (`offline`).
Afterwards every line either typed is in the file and on both screens once and in
order, the document that the host stored says the same, and so do both pages
after a reload. `DEV_ID` has to be given, since it stops that stack's containers:

```bash
DEV_ID=<id> node e2e/browser/host-away.mjs
ONLY=host,backend DEV_ID=<id> node e2e/browser/host-away.mjs
```

`browser/snapshots-exact.mjs` is three classmates typing in one file at random
places and paces for `SECONDS`, each cut off from the host, the backend or both
now and then, and running the file now and then. Every page keeps each text that
its editor drew, with the time. So each save, and each run's snapshot as the server
rebuilds it, is compared with what was on its author's screen in the millisecond
it was made: it prints how many were what the screen showed, and the first that
wasn't, with the difference. At the end every word typed is in the file and on
every screen once. `SEED=` picks other places and cuts. Three pages and their
kernels take about 3 GB. Where there is less, `LIGHT=1` (in `agent.mjs`, for any
script) makes a page take 580 MB and not 970, `RUNS=1` loads one kernel and not
three, and `PEOPLE=2` leaves a person out. With under 500 MB left the machine stalls
for tens of seconds, and clicks time out that have nothing wrong with them:

```bash
SEED=2 SECONDS=180 node e2e/browser/snapshots-exact.mjs
SEED=2 LIGHT=1 RUNS=1 node e2e/browser/snapshots-exact.mjs
```

`browser/save-cost.mjs` measures what one person's save costs the others who
have the file open: the requests each of their pages makes to the backend, by
path, and the bytes, for a file of 2 kB and one of 200 kB.

```bash
SAVES=10 SIZES=2,200 node e2e/browser/save-cost.mjs
```

`browser/outside-writes.mjs` writes the file whole from outside, as an upload or
a program does, while classmates type in it: with the documents' host up, stopped,
and killed just after the write. Every line typed and every write has to be there
once. It also counts what a page asks for while a write waits for the host
(`waiting`), and how soon a page that can't reach the host shows a write
(`blocked`), also to somebody who may only read (`reader`). `FAULT` puts a fault in
the page's own code as it is served, and one of those three should then fail.

```bash
DEV_ID=<id> node e2e/browser/outside-writes.mjs
ONLY=waiting FAULT=saves-again DEV_ID=<id> node e2e/browser/outside-writes.mjs
```

`browser/page-knows.mjs` is about what a page takes a file to be at, where it could
be wrong: a file that others began to type in since the page was loaded (`late`), one
that a program on this page wrote and nobody has yet (`program`, and with Stop pressed
as it waits, `program-stopped`, `cpp-stopped`), a program that can't read a file
(`unreadable`), writes one that a classmate saved meanwhile (`stale`, `stale-open`, and `log` with the
file held open), or cuts one short and replaces another (`idioms`), a run pressed before
there is a kernel to spare (`no-kernel`), what a snapshot
names of such a file (`snapshot`), a save refused on its second try (`refused`), and a
write from outside in the same moment as a save (`moment`). `solo` looks for one
student's name and "run" in History, and `together` counts how many of two people's
saves are kept beside the file. In `rescue` a classmate and the documents' host are
gone, and the page that is left saves what he typed: History says "saved from the
shared document". `browser/host-owes.mjs` starts the documents' host
with a file that it owes something and nobody there (`owed`), and with the backend
away (`health`), and kills it as it stores a write from outside (`fenced`). Both say
more at their start:

```bash
DEV_ID=<id> node e2e/browser/page-knows.mjs
ONLY=snapshot FAULT=snapshot DEV_ID=<id> node e2e/browser/page-knows.mjs
DEV_ID=<id> node e2e/browser/host-owes.mjs
```

`browser/backup.mjs` puts the stack's database back to a dump it made a minute
before, with the documents' host running and two people typing, and gives the stack
its own database back at the end. Nothing else may use the stack meanwhile:

```bash
DEV_ID=<id> node e2e/browser/backup.mjs
```

`browser/incomplete.mjs` puts one back that lacks what a student typed since, while
what she typed after that is in her outbox, and she doesn't open the files again.
The host's `/health` then counts them (`incomplete`), and says `owed` after five
minutes. One is whole again once she opens it in the same browser, and the other is
no longer counted once it is deleted. Takes about eight minutes, alone on the stack:

```bash
DEV_ID=<id> node e2e/browser/incomplete.mjs
WAITS=0 DEV_ID=<id> node e2e/browser/incomplete.mjs   # without waiting for `owed`
```

`browser/left-behind.mjs` is about what a page leaves on its computer as it goes, and
whether the next visit finds it: after a backup was put back that the page had only
just heard of (`set-back`), and from a tab that crashed with saves waiting behind some
that another tab had sent (`two-tabs`), or from two tabs whose saves wait behind each
other's (`both-tabs`). `set-back` has to be alone on the stack:

```bash
DEV_ID=<id> node e2e/browser/left-behind.mjs
ONLY=two-tabs FAULT=behind DEV_ID=<id> node e2e/browser/left-behind.mjs
```

`browser/restore-while-typing.mjs` puts an older version back, from History, while
two others type in the file: with the documents' host there (`up`), with a
classmate's save taken while the restore is on its way (`late`), and with the host
stopped before the restore and started 20 s after (`away`). A restore that comes late
is refused like any write that is out of date: the dialog says so, and pressed again
it is made. The restored text is
in the file once, so is every line typed since, all screens and the stored
document agree, also after a reload, and History shows the restore and the merged
typing.

```bash
DEV_ID=<id> node e2e/browser/restore-while-typing.mjs
```

`browser/big-files.mjs` measures a file of 10 kB, 1 MB and 5 MB: how long it takes
to open and to take a key, how long a key takes to be drawn, for how long the page
is held up, and how big each save's requests are.

```bash
SIZES=0.01,1,5 node e2e/browser/big-files.mjs
```

`browser/people.mjs` is what these share: classmates in one workspace, each with
a browser profile of their own, whose ways out can be cut and put back.

`browser/typed-at-once.mjs` opens `main.py` and types and runs the moment
the editor appears, with no wait, and checks the server then holds what was
typed. The first editor on a page used to be watched only once its language
server was up, a second or so later: typing in that second ran, and was
never stored.

```bash
node e2e/browser/typed-at-once.mjs
```

`browser/run-imports.mjs` checks that running Python leaves no file the
student didn't write, and that every kind of import still works. It runs the
kernel from the app's source over files in memory, a fresh kernel a run:
a module beside the run file, a folder with its own `__init__.py` and one
without, a run file in a folder importing from the top and from beside it,
numpy imported by the run file, by a module beside it and by one in a
folder, and a run file in a folder named `statistics`, which still gets the
standard library's. After each run the files are exactly the ones it was
given. Then, in a student's workspace, `main.py` imports a file beside it,
and no `__init__.py` appears in the tree or on the server. It calls no model.

```bash
node e2e/browser/run-imports.mjs
```

`browser/run-plots.mjs` checks that a kernel loads matplotlib when something
in the workspace could want it, and not otherwise. Over files in memory, as
above: programs of Python's own modules run without it; pyplot imported by
the run file or by a module beside it, `plt` with no import, and pandas'
`plot` all draw; numpy is there for a file run by its path; and a kernel
whose second run is the first to plot, as a notebook's may be, draws and
leaves the student's own `Image` alone. It calls no model.

```bash
node e2e/browser/run-plots.mjs
```

`browser/call.mjs` is a shared workspace's call, in two browsers with
Chromium's fake camera and microphone. An unshared workspace offers no call,
and sharing it brings the Call button. The owner is signed as the host and the
visitor as a participant, both for one session, and the join reaches Zoom. It
needs `ZOOM_VIDEO_SDK_KEY` and `ZOOM_VIDEO_SDK_SECRET` in `backend/.env`. Then:

- **A real Video SDK key:** both join; each panel lists both people; with one
  person's camera and microphone on, the other receives them (counted in
  bytes, since headless Chromium draws video tiles blank) and is given a tile
  for them; when one leaves, the other's panel lists only themself. About two
  minutes of a two-person call on the key's account.
- **Made-up values:** Zoom refuses the key; the panel says so, and a second
  try gets as far again.

```bash
SECRET=<the secret> node e2e/browser/call.mjs   # checked absent from all the browsers received
```

`browser/code-cursors.mjs` opens one Python file in two tabs, one of them
named as the call remembers a name, and checks that each tab draws the
other's caret: at once, before anybody has moved; with the selection shaded
and the name beside the caret, in one color; following the caret to another
line, and down when a line is added above it; and gone when its tab closes.
The tab that gave no name is drawn by its color alone.

```bash
node e2e/browser/code-cursors.mjs
```

`browser/json-dual-editing.mjs` opens one `.tree.json` file in two tabs -- two
Yjs clients in its room -- and checks the structured editor end to end: a
structured edit reaches the text and is stored, typing in one tab updates the
other's tree, broken text marks only the broken part, two tabs changing one
number at once end on one of the two values with nobody asked to choose, and
undo takes back only its own edit.

```bash
node e2e/browser/json-dual-editing.mjs
SHOTS=/some/dir node e2e/browser/json-dual-editing.mjs   # and keep screenshots
```

`browser/board-text.mjs` is the same design backing a whiteboard: a `.board`
file is its JSON text, one record per line, drawn by tldraw. In two tabs it
checks that a new, empty board is written and stored as one; that drawing a
shape stores its record; that the other tab draws it, and each the other's
cursor; that the board's text
can be shown beside it and edited there, changing the drawing in the other
tab; that moving a shape changes that one line and nothing else; that broken
text is said and holds the shape as it was; that both tabs dragging one
shape at once end on the same place; and that digits typed into code are not
taken by a board that is open too. See `frontend/src/lib/editors/whiteboard/text-records.ts`.

```bash
node e2e/browser/board-text.mjs
SHOTS=/some/dir node e2e/browser/board-text.mjs   # and keep a screenshot
```

`browser/math-tools.mjs` is the board's math tools with a group in them:
three tabs, one worked-steps shape (each line checked against the one
before: ✓ ✗ ⚠ ?) and one number line. It checks that the line that breaks a
derivation is marked ✗, with the reason, in every tab. Then two tabs type into
one line's reason at once while a third fixes the wrong line: every
character from both typists is stored (it counts the losses), the fix is
stored, and every tab marks the line ✓. Three tabs then add two points and a
ray to one number line at once, then one labels a point while another
toggles it open. All of that is stored, and each tab says the ray as
`x ≥ −1` and `[−1, ∞)`. Two tabs dragging one point at once end with it in
one place. Last, the stored file parses and no tab threw an error. See
`frontend/src/lib/editors/whiteboard/steps.ts` and `numberline.ts`.

```bash
node e2e/browser/math-tools.mjs
SHOTS=/some/dir node e2e/browser/math-tools.mjs   # and keep screenshots
```

`browser/notebook.mjs` is the same design backing a Jupyter notebook: a
`.ipynb` file is its JSON text, in Jupyter's own format, edited cell by
cell. In two tabs it checks that a new notebook is written and stored; that
typing reaches the other tab; that both tabs typing into ONE cell at once
keep both their typing; that both adding a cell at once keep both; that
cells run in one kernel the notebook holds (one cell's variable is the
next's) and the output reaches the other tab and the file; that a figure
and a lot of printing go to the workspace's blob store, the file keeping
references and the first lines (the other tab fetches and shows them, and
says the outputs came from another session's kernel); that the
notebook's text, in Monaco, edits the cells; that deleting a cell while
somebody types in it removes it cleanly; that both moving one cell at once
move it once; and that the stored file is a notebook Jupyter would open.

```bash
node e2e/browser/notebook.mjs
```

`browser/cards.mjs` is the same design backing a flashcard deck: a `.cards`
file is its JSON text (`frontend/src/lib/editors/cards/format.ts`), edited card by
card through `lib/json/document.ts`. In two tabs it checks that a new deck is
written and stored; that typing reaches the other tab; that both tabs typing
on one card at once -- slowly, and as fast as keys go -- keep every
character; that adding, deleting and moving cards reach the other tab, and
both moving one card at once move it once; that the deck's text, in Monaco,
edits the cards; that studying (an attempt, the answer beside it, Got it /
Not yet) moves cards between boxes in the file; that both tabs and the
server hold one deck; and that the file's history lists its versions, each
saved one with who saved it, and restoring one brings its cards back in both
tabs.

```bash
node e2e/browser/cards.mjs
SHOTS=/some/dir node e2e/browser/cards.mjs   # and keep screenshots
```

`browser/beat.mjs` is the same design backing a step sequencer: a `.beat`
file is its JSON text (`frontend/src/lib/editors/beat/format.ts`), drawn as a grid
and played in the browser. In two tabs it checks that a new, empty file
becomes the starter beat, each track's steps one line of the file; that a
step toggled in one tab is on in the other and changes one element of the
stored file; that both tabs toggling different steps at once keep both,
and setting one note to two at once leaves one of them; that both typing
in one track's name keep both typings; the tempo, and adding, moving and
deleting a track across tabs; that typing in the beat's text changes the
grid in the other tab; that playing moves the playhead and stopping stops
it; that both tabs show what the server holds; and that the file's history
lists its versions and restoring one brings that beat back in both tabs.

```bash
node e2e/browser/beat.mjs
```

`browser/circuit.mjs` is the same design backing a physics lab: a
`.circuit` file is its JSON text (`frontend/src/lib/editors/circuit/format.ts`), a
breadboard of DC parts placed by dragging from dot to dot and solved live
(`solve.ts`: the current in every part, bulbs glowing by their power,
shorts and open loops said in words). In two tabs, by mouse, it checks
that a new file becomes the starter (a battery and a lit bulb), every point
one line of the file; that dragging an end and placing a bulb make two
bulbs in series, each half as bright, with the inspector reading 0.45 A and
V = I x R; that a parallel branch built in the other tab lights fully here;
that both typing in one label keep both, and both placing a part keep
both; that a wire across the battery is a short circuit in both tabs, and
deleting it puts it right; that a switch opened in one tab puts the bulbs
out in the other; that the battery's volts typed in the text change the
current; that both tabs show what the server holds; and that restoring an
earlier version brings that circuit back in both tabs.

```bash
node e2e/browser/circuit.mjs
```

`browser/molecule.mjs` is the same design backing a chemistry model kit: a
`.molecule` file is its JSON text (`frontend/src/lib/editors/molecule/format.ts`) --
atoms, and bonds that name two atoms by id -- drawn on a canvas, with the
formula, molar mass, the molecule's name once it is right, and every atom
whose bonds do not add up. In two tabs it checks that a new, empty file
becomes water (named, with the oxygen's lone pairs drawn); building ethanol
by mouse -- bonds dragged out of atoms, the over-bonded oxygen flagged in
both tabs, a hydrogen erased, hydrogens filled in -- until both tabs say
C2H6O, ethanol; typing in the name and notes, dragging an atom and cycling
a bond, all at once in two tabs, all kept; one tab removing an atom while
the other bonds to it (by mouse, and by the document handles in the same
instant), after which, once the server holds what both tabs do, no bond in
the stored file points at nothing; typing in the molecule's text changing the
other tab, and Ctrl+Z and Ctrl+Y there taking back and redoing that and only
that, even after the other tab typed above it; that nothing brought the
tidied bond back; and the file's history. Its checks of the stored file wait
for quiet rather than for a fixed time: a tidy waits for the text to be left
alone for 2 to 4 s, and a check that reads sooner reads a store still on its
way.

```bash
node e2e/browser/molecule.mjs
```

`browser/reading.mjs` is an interactive reading: a `.reading` file
(`frontend/src/lib/editors/reading/format.ts`) holds the whole text with its
exercises unanswered, so it ships as a starter file, and answering writes
only that exercise's `answer` and `checked` -- one line each. The script
opens a new empty `.reading` (it becomes an empty reading that says how to
write one), then answers a multiple choice wrong and then right, a select-all with one too
many, a short answer and a code exercise (as expected, and neither drawn in
the red of a wrong pick); checks the stored file differs from
the starter only in those lines; and asks the tutor for a hint on one left
wrong, which it gives without changing the answer. It makes its own small
reading; `ACTIVITY=<slug> READING=<file>.reading` runs it on one an activity
hands out. How to write a reading: `frontend/src/lib/editors/reading/README.md`.

```bash
node e2e/browser/reading.mjs
```

`browser/markdown.mjs` is a Markdown file and its preview
(`frontend/src/lib/editors/markdown/`): the text, the preview or both side by
side, what a second tab types appearing in the preview without moving what is
read there, the two scrolling together, and the caret, the place and Ctrl+Z
living through a turn from one to the other, and the place through a look at
another file's tab. It checks that Enter in a list
and Ctrl+B are stored as typing is, that Ctrl+B again ends what is bold and
takes no words with it, that links open the workspace's files,
that a file written to do harm runs nothing and asks no other site for
anything, that an old version is drawn, and that a key takes no longer in a
file of 200 KB. `SHOTS=<folder>` keeps pictures, light and dark.

```bash
node e2e/browser/markdown.mjs
```

`browser/matrix.mjs` is a linear transformation in two tabs: a `.matrix`
file (`frontend/src/lib/editors/matrix/`) is a 2x2 matrix drawn as what it
does to the plane. A new empty one becomes the identity. A shear opens in
both tabs with the same determinant, kind and image of `v`. Dragging î's tip
in one tab writes the new matrix once it is let go, and the other tab
follows; typing an entry in the other writes it back. Both type in the notes
at once and both sentences are kept, and a vector added in one is drawn in
the other. Last, it checks that what the tutor would be told carries the same
numbers.

```bash
node e2e/browser/matrix.mjs
```

`browser/storm.mjs` is two tabs editing one file as fast as the UI lets
them, for `SECONDS` each -- a JSON file through its text and its tree, then
a notebook through its cells, a deck, a beat, a circuit, a molecule, and a
whiteboard's worked steps and number line through their own controls
(`ONLY=circuit`, `ONLY=molecule`, ... for one) -- and then checks both
tabs, and the server, hold the same thing, and that it is valid.

```bash
SECONDS=60 SEED=3 node e2e/browser/storm.mjs
PEOPLE=4 ONLY=board node e2e/browser/storm.mjs   # four people on the board's math tools
```

When a storm ends with a broken file, `RECORD=<path>` saves every tab's
history of each section's document (a development build logs each room's
Yjs updates when the page sets `window.__record`), and
`browser/replay-history.mjs` replays it to name the first update that broke
the text: one of the tabs (and what made it -- settling, tidying, a
person's edit) or a write from outside, which the server put in the document.

```bash
RECORD=/tmp/run.json PEOPLE=3 ONLY=molecule node e2e/browser/storm.mjs
node e2e/browser/replay-history.mjs /tmp/run.molecule.json around
```

`browser/collab-host.mjs` hands a workspace to several AGENTS at once, each
through its own browser session (its own context, tab and Yjs client),
over HTTP: `curl localhost:7311/help` lists what they can do -- type into
and run notebook cells, edit the JSON plan through its tree or its text,
draw and label on the whiteboard -- every action a real click or keystroke.
`POST /stop` checks every session shows the same thing as the server, and
that every file is valid. `collab.mjs` is what all of these share: one
enrolled user, files made through the real transactions route, and what the
server stored read back.

```bash
SESSIONS=A,B,C node e2e/browser/collab-host.mjs
```

All of these files' settling rules are `frontend/src/lib/json/settle.ts`.

`browser/tutor-documents.mjs` is the tutor working on structured documents,
for real -- a real model through the real chat: it reads a flashcard deck
(which card the study counts say is missed most, changing nothing), offers
new cards as a card in the chat that changes nothing until the person presses
Apply, and then marks the applied cards as its own, which "undo the tutor's
change" takes back. Then the person switches on "let the tutor change my
files without asking", and the tutor rewrites a card while the person types
into it in another tab (both kept), puts a snare on a beat's 2 and 4, fixes a
notebook cell, and sets a value in a JSON file. Checks are on what the files
hold. See `frontend/src/lib/documents`.

```bash
node e2e/browser/tutor-documents.mjs
```

`browser/board-edits.mjs` is how the tutor changes a whiteboard, without a
tutor: every edit by path (`items[shape:a1].steps[1].latex`) made on a real
board through its open document, and what the board's file then holds. An item
of each type is added and changed; a call is one Ctrl-Z; an edit that could not
be made is refused before it is offered, saying why.

```bash
node e2e/browser/board-edits.mjs
```

`browser/tutor-board.mjs` is the tutor and a whiteboard, for real -- a real
model through the real chat. The board is small, so a question carries its
items whole, beside a line about it (how many items of each kind); once it
holds handwriting, the picture of the board taken when the person asked
goes too. Asked which line of some worked steps is wrong, it names the line
the checker marks wrong. Asked for a note beside them, and for that line to be
put right, it offers each as a change to the board, and Apply makes it. Asked
what shape a triangle drawn by hand is, it says a triangle, which only the picture shows. Each answer's tools are
printed: neither should need `read_file`. See "What a question carries" in
`TUTOR.md`.

```bash
node e2e/browser/tutor-board.mjs
```

`browser/tutor-side-by-side.mjs` is the tutor with two files side by side,
for real -- a real model, the dock split as a person splits it, by dragging
a tab to the edge of a panel. A board beside a flashcard deck, the board
focused: asked to fix a wrong card, the tutor offers its change to the deck,
the card names the deck, and Apply changes the deck and not the board. Two
boards side by side, the right one focused: asked to put a note on the left
one, the card names the left board and the note lands there. Checks are on
what each question sent (`files_on_screen`, `focused_path`), where each card
says its change goes, and what the files hold. Under automation, a drop
started from a board's own tab stalls over the canvas, so the second split
drags a plain file's tab and opens the second board in the new panel. See
"Which file a tool means" in `TUTOR.md`.

```bash
node e2e/browser/tutor-side-by-side.mjs
```

`browser/tutor-code.mjs` is the tutor reading and fixing code, for real -- a
real model through the real chat. `main.py` calls a helper in another file
that divides by zero on an empty list, and has been run. Asked "why does my
program crash?", it says why and changes nothing -- or, when the course
carries the errors skill `filesystems.mjs` writes, asks first what they
expected, and the test student answers. Asked "can you fix it?", a card
offers the change, and nothing changes until it is clicked. (Both may be
answered from the traceback alone, which shows the failing line.) Apply
changes the file on the server, and one Ctrl-Z in the editor puts it back.
After a reload every card is drawn as it was left, the applied one applied.
Last, asked what a third file defines -- one nothing opens, imports or
puts on screen -- the answer names its function, and the answers show the
`read_file` or `search_files` call it came from. With "let the tutor change
my files without asking" switched on, a change is made with no click and its
card says so. Checks are on the tool calls shown and on what the files hold. See `frontend/src/lib/tutor/code.svelte.ts`
and `TUTOR.md`.

```bash
node e2e/browser/tutor-code.mjs
MODEL=gpt-5.6-terra node e2e/browser/tutor-code.mjs   # any offered model, without restarting the backend
```

`browser/tutor-config.mjs` is one tutor, set up by its course, for real
(see "How a course sets its tutor up" in `TUTOR.md`). The platform admin makes
a course of the run's own, so nothing changes in the seeded one. Staff write
`/course/TUTOR.md` ("begin every answer with AHOY") and the student's tutor
does; then `/activity/TUTOR.md` ("begin with ONWARD instead") and it follows
the activity's. Staff set the course's changes to "Offer each change" in the
admin page's "Course settings and files", with the drop-down of the form its
`settings.json` opens as: once the file is saved and applied, the form
says it is in effect, saved by them, the student's workspace says `offer`,
and their "Edits on" switch is gone. Then the
activity says the tutor changes nothing and keeps no notes, and its
`settings.json`, opened in "Activity settings and files", shows so, with the
course's `TUTOR.md` and then the activity's in the preview beside it: asked to
fix a crash, the tutor offers no card and the file is unchanged, and the Files
menu leaves out `/tutor` and `/memory`. Last, a model the server does not
offer is refused, and staff naming another get it. A student naming one is
refused only in production: in development anybody may, which `MODEL=` relies
on. Needs the development seed's platform admin. Give the same `DEV_ID=<id>`
as for `filesystems.mjs`.

```bash
node e2e/browser/tutor-config.mjs
```

`browser/tutor-prefill.mjs` is the prefill, with a decider or without one
(`TUTOR_PREFILL_MODEL` empty or `off`, or no `OPENROUTER_API_KEY`), checked on
what each answer kept in `wsfs_chat_prefills`: asked with no file open, the rule
sent nothing; asked with `main.py` open, the answer streams in, the rule's read
is `text main.py`, and the file under the question opens to show that text;
asked with a file of 15,600 characters open, past the rule's 12,000, the file was
on screen and the rule did not send its text (a decider may). The checks are
on the rows, not the words, so the tour's stand-in model will do
(`DEV_COMPOSE_OVERRIDE=tour/stand-in-model/compose.yml`; see `tour/README.md`).
The rows are read with `psql` in the stack's database container, read-only:
give the same `DEV_ID=<id>` as the stack. See "The prefill" in `TUTOR.md`.

```bash
DEV_ID=<id> node e2e/browser/tutor-prefill.mjs
```

`browser/layouts.mjs` is an activity's layout: what a student sees of their
work. It makes a new activity with two starter files, `main.py` with
`INSTRUCTIONS.md` shown above it (its `metadata` in the settings), and sets
its layout through the admin route, which writes it into the activity's
`settings.json`. A new student then sees everything under `full`, with the
empty chat saying the defaults ("Ask the tutor"), is not given
`INSTRUCTIONS.md`, and finds its text in the panel above `main.py` when they
open it, and nothing above `notes.md`. Under `file_and_chat`, `main.py` is
open beside the tutor with the same text above it, and no explorer. Under
`chat`, the tutor is alone, the width of the page, saying the words the
activity's settings set (`tutor.chat_title` and the rest). The student makes
a guest link, and a browser with no account opens it: the guest has no tutor
panel at all, and the files reach the page's right edge where it would have
been, with `main.py` alone under `file_and_chat` and the explorer and files
under `chat`. Staff opening the activity's own files see all of them whatever
its layout, because a layout shapes only a student's work. A layout naming a
file that isn't a starter file is refused and changes nothing. Needs no
model. Each run adds an activity to the seeded course.

```bash
node e2e/browser/layouts.mjs
```

`browser/settings-status.mjs` is where a settings file stands, told to every
page that has it open (see "Files the app acts on" in `FILESYSTEMS.md`). The
platform admin makes a course of the run's own with an activity, and an
instructor opens the activity's `settings.json` in `/app/embed/` (what the
admin page frames): its tab says "Activity settings", and its top says it is
in effect, saved by the admin. The admin changes what the chat is titled
through the admin route, and the instructor's page shows the new value and a new version
in effect without a reload. The instructor types a link name that isn't one:
the page says it isn't in effect and marks the field. A second page opened
after that says the same at once, and fixes it; the first then says it is in
effect, saved by the instructor. Each page asks for the watched list once.
Needs the development seed's platform admin, and no model.

```bash
node e2e/browser/settings-status.mjs
```

`browser/filesystems.mjs` is the file systems beside a person's work, for
real (see `FILESYSTEMS.md`). Staff write the course's files; a student reads
them and the server refuses them a write. The student opens their tutor's
notes and what tutors remember in two more tabs, then asks in their work a
question only the course README answers and asks the tutor to keep track of
their progress: the answer has it, the tutor writes a `progress.md` (dated
today) in `/tutor` or `/memory`, and that tab shows it appear without a
reload. Asked to check a claim, the tutor writes `/tutor/check.py`, which
imports the student's file, and runs it with `run_file`; it printed the
right thing and the student's file is unchanged. Asked to bring its progress
file up to date and say how it has changed, it edits the one file and reads
its `file_history`. The Files menu leads from the work to the notes, each
entry named by the folder the tutor knows it as. Last, the student shares
their work and staff join it: asked how the student is getting on, the
staff member's tutor answers from the student's progress notes, changes
none of them and writes nothing of the staff member's own, and the staff
member's Files menu opens those same notes at `/tutor`. Safe to run again: the
course's README is written once. On a stack started with
`./dev.sh --id <id>`, give the same `DEV_ID=<id>` so `enroll.sh` finds its
database.

`browser/run-file.mjs` checks `run_file`'s kernel with no model, calling the
browser tool as the chat would:
- imports of the student's files and the tutor's own;
- a second run in the same page;
- every folder at its own path (`/course`, `/memory`, …);
- what a run writes and deletes in `/tutor` and `/memory` coming back to be
  kept, an empty folder included;
- changes elsewhere reported as not kept;
- an error naming files as the tutor knows them;
- `__main__`.

It imports the app's source through the vite dev server.

```bash
node e2e/browser/filesystems.mjs
node e2e/browser/run-file.mjs
```

Go and Rust run in the browser through the C/C++ kernel
(`frontend/src/lib/kernels/go/`, `frontend/src/lib/kernels/rust/`).
`browser/run-go.mjs` and `browser/run-rust.mjs` check each kernel case by
case: output, a second run, files across a package or crate, stdin, compile
errors with the workspace's file names, warnings, panics, exit codes, and
Stop. `run-rust.mjs` prints how long the first run and a later one took.
`browser/run-go-in-workspace.mjs` and `browser/run-rust-in-workspace.mjs`
do it as a student would: a file in the workspace, highlighted, Run, and the
program's question answered in the terminal.
`browser/run-rust-tests-in-workspace.mjs` is a Rustlings-shaped file, a
`main` with a passing and a failing test: Run runs `main`, and Test, beside
it, runs the tests and shows cargo test's report. The kernel checks import the
app's source through the vite dev server.

```bash
node e2e/browser/run-go.mjs
node e2e/browser/run-rust.mjs
DEV_ID=<id> node e2e/browser/run-go-in-workspace.mjs
DEV_ID=<id> node e2e/browser/run-rust-in-workspace.mjs
DEV_ID=<id> node e2e/browser/run-rust-tests-in-workspace.mjs
```

`browser/guest-link.mjs` is a guest link for real (see `FILESYSTEMS.md`).
Staff allow guest links in the activity; a student makes one in the Share
panel; a browser with no session opens it, lands in the student's workspace
with the secret gone from the address bar and "Guest" in the account menu,
and with no tutor: its load says `tutor: false` and its page has no tutor
panel, where the student's has one. The guest types into the student's file,
which the server then has. The guest reaches no course's activities, no
admin route and no course files. Where
calls are configured, the student and the guest join the call and each sees
the other. Last, the student turns the link off and the guest's next request
is refused. Staff's setting is put back at the end.

```bash
node e2e/browser/guest-link.mjs
```

`MODEL=` works for every script built on `collab.mjs`'s `session`: each
workspace is asked for with `?model=`, which the backend honors for any
model it offers (and refuses, rather than swaps, for one it doesn't).

`browser/agent-login.mjs` is an AI agent's sign-in (see `AGENT-LOGIN.md`),
on a stack started with `AGENT_LOGIN=1` in `backend/.env`. An admin issues a
token in the `AgentTokens` panel, which shows it once; the script, outside the
browser, signs in with it as a student and as the admin, by email in a header,
and calls the API as each; as the admin it still can't issue itself a token,
make an admin, or log the person out;
an email with no account is refused and makes none, and so is an email header
given twice; the panel then shows the token used, and revoked there, it is
refused and the session it made has ended. It reads the backend's log, to see
each use named by the token's name and the token nowhere, so BACKEND names the
backend's container. It revokes what it issued, whatever happens.

```bash
BACKEND=wsfs-aitutor-backend node e2e/browser/agent-login.mjs   # docker ps for the name
BACKEND_LOG=/path/to/backend.log node e2e/browser/agent-login.mjs  # a backend run outside docker
```

`browser/lti.mjs` is launching from a course (see `LTI.md`), from a made-up
LMS that the script runs itself: real LTI 1.3, its own RSA keys, its pages on
127.0.0.1 so that the launch's POST back is cross-site, as from a real LMS. An
admin registers it in the admin panel; a launch from a course not connected
yet signs in and says so; the admin connects the course; launches (one begun
by a link, one by a POST) then land in the activity's workspace, enrolled; a
launch carried to a second browser is refused there and used up; seven logins
begun in one browser leave it one state cookie, of five, and its session. The backend
fetches the LMS's keys from the stack's docker network gateway, where the
script serves them, so NETWORK names that network. It leaves nothing
registered.

```bash
NETWORK=wsfs-aitutor_default node e2e/browser/lti.mjs   # the stack's network: docker network ls
```

`collab-host.mjs` also serves a deck, a beat, a circuit and a molecule, and an `ask` action, so the
agents driving it can ask the tutor about any of the files while the others
work.

`browser/admin-clone.mjs` drives the admin page's CloneActivity panel as
the seeded admin. It copies the Python activity, checks that the same name is
refused the second time, copies the C++ one into a course chosen explicitly,
and opens the Python copy as a new student, whose starter file must be the
original's. Each run adds two activities to the seeded course:

```bash
node e2e/browser/admin-clone.mjs
```

`browser/starter-folders.mjs` makes a new activity with a starter file in a
folder (`week1/hello.py`) and opens it as a new student, who must find that
file in its folder and nowhere else. It then checks the rule the server
places starter files by: the student deletes the top-level starter file, and
after a reload it has not come back; the admin adds another starter file, and
after another reload it is in the student's existing workspace. Each run adds
an activity:

```bash
node e2e/browser/starter-folders.mjs
```

`browser/drop-upload.mjs` is dragging files and folders from a desktop onto
the explorer. Files over the space below the rows mark the whole tree; over a
folder's row, that row is marked and painted; over a file inside a folder, the
folder's row. A file dropped below the rows is at the top of the workspace, in
the explorer and on the server with what it held; a dropped folder keeps its
files, a folder inside it and an empty one; a file dropped on a folder's row
is in that folder, which opens if it was closed; a name already taken is
numbered (`dropped_root-1.py`);
and a row of the tree dragged onto a folder (Playwright's own drag) still
moves it. Headless Chromium cannot drag a real file, so the drags are
`DragEvent`s at the element under the point, carrying real `File`s made by
the script; a folder is carried as entries in the shape
`webkitGetAsEntry()` gives, which a script's `DataTransfer` cannot make. That
a read-only panel takes no drop is checked in `FileTree.svelte`'s own tests.

```bash
node e2e/browser/drop-upload.mjs
```

**Say what the scripts ran against.** `./dev.sh` serves the files of its folder as
they are at that moment. If somebody edits them there while a script runs, it has
checked nobody's commit, and the pages reload under it. For results that are to
count, serve a worktree that nobody works in, name its commit in `SERVED_COMMIT`
(every script prints it first), and run this before and after. It compares every
file under `frontend/src/lib` and `frontend/src/routes` with what the app serves. That
says nothing of whether it works, so `browser/opens.mjs` opens a workspace and types
in it: run both before a set of checks.

```bash
SERVED_COMMIT=<commit> node e2e/browser/served.mjs
node e2e/browser/opens.mjs
```

**If Chromium will not start** (`libcairo.so.2: cannot open shared object
file`), the full build is missing system libraries. `agent.mjs`'s `launch`
falls back to the cached headless shell, which needs far fewer; `CHROME=` picks
a binary outright.

### Four things that will waste your afternoon

**Chrome abandons page loads when Docker changes its networks.** Creating or
removing a Docker network (every isolated backend test run does both) changes
the machine's network interfaces, and Chrome answers by aborting whatever it is
loading with `net::ERR_NETWORK_CHANGED`. The script then fails somewhere
unrelated: a navigation times out, a module import fails, a save never arrives.
Don't run browser scripts on a machine where other work is starting and
stopping containers; if a run fails like this, look for that error before
looking for a bug.

**Chromium does not trust the devcontainer proxy's CA.** Playwright's browser
ships its own trust store, so every third-party CDN the app loads — pyodide
above all — fails with a bare `TypeError: Failed to fetch` that reads exactly
like an application bug. `agent.mjs` passes `--ignore-certificate-errors` for
this reason. Without such a proxy it is unnecessary and harmless.

**Monaco renders spaces as non-breaking spaces.** Text that is plainly on
screen fails `includes()` against the string that was typed, so a save that
worked is reported lost. `usage.mjs` normalizes ` ` before comparing.
This cost three "failing" runs before it was spotted.

**There is more than one Monaco on the page.** The editor, the chat
attachment and the whiteboard each mount one, so `.view-lines` first() often
resolves to an empty one. Read them all and join.

### Known asset failures

- `https://cdn.tldraw.com/...` fonts and embed icons fail here with
  `ERR_FAILED`; that host returns **502 from the devcontainer proxy**, so it
  cannot be judged from inside one. Check it outside the container before
  concluding anything.
