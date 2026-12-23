# Two people, one workspace
<!-- nav: Sharing -->

```video
name: teacher-joins-a-student
poster: 38
caption: The student (left, or above on paper) runs the lab, asks the tutor to keep notes, and shares the workspace. Their teacher (right, or below) opens the link, sees the same files and runs, and asks the tutor how the student is getting on.
```

Two people, side by side. Put yourself in either seat with `tour/demo.sh state student-with-notes`. It drives a headless browser through the student's half, so the run and the tutor's notes are real. Then it prints one link for the student and one for the teacher, already pointed at the student's workspace.

## Who may open whose work

The link the Share button hands out is just the activity plus whose work it is: `/app/?activity=lab-1-averages&user=<their id>`. The link grants nothing. Whether it opens is decided **on every request** by one rule in `backend/routes/filesystems.py`. Every wsfs route asks it through the `authorize` dependency:

```snippet
file: backend/routes/dependencies.py
from: async def authorize_workspace_access(
to: Routes that change files ask
```

The rule is read in one SQL statement (the "facts"), then decided in Python. For a person's work: you must have joined it, the activity must be open to you, and if you are not its owner, either the activity is **peer-to-peer** or one of you is staff:

```snippet
file: backend/routes/filesystems.py
from: def _decide(facts, user_id: ID) -> Access | None:
to: return "read" if facts.asker_role is not None else None
mark: facts.peer_to_peer
mark: force_readonly_for_others
```

The same rule is also written the long way, one query at a time (`access_to_by_queries`). A test runs **every person against every workspace** in a course built to have every case, and checks that the one statement and the long way agree:

```snippet
file: backend/routes/__tests__/access_facts.py
from: """`filesystems.access` decides in one statement
to: """
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/access_facts.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/workspace_share.py -k peer_to_peer
```

Because access is decided on every request, a change to the activity takes effect at once. Turn peer-to-peer off and a classmate who had joined is out, while staff keep their access. A live stream rechecks too (`still_reaches` in `routes/dependencies.py`):

```snippet
file: backend/routes/__tests__/workspace_share.py
from: async def test_a_classmate_who_joined_is_out_once_peer_to_peer_is_turned_off(
to: assert reopen_response.status_code == status.HTTP_403_FORBIDDEN, reopen_response.text
```

## The tutor knows who is asking

When the teacher asked "How is this student getting on?", the tutor read **the student's** notes. A teacher looking at a student's work is there about the student. Their own notes beside it would be notes on the instructor, kept as if they were a student. So whose `/tutor` folder goes with a workspace depends on who is looking:

```snippet
file: backend/routes/filesystems.py
from: async def learner(session: AsyncSession, viewer: ID, owner: ID, course_id: ID | None) -> ID:
lines: 24
mark: may_administer_course
```

The test is a table of who looks and whose notes they get:

```snippet
file: backend/routes/__tests__/whose_notes.py
from: learners = {
to: assert await filesystems.learner(test_session, instructor.id, instructor.id, course.id) == instructor.id
```

The briefing works out whether the model is answering staff (`answers_staff`) and tells it so. The student's notes are read-only to the tutor then (`llms/tutor/mounts.py`): it writes no notes about the student while the teacher asks.

```snippet
file: backend/llms/tutor/briefing.py
from: learner = mounts.learner_of(folders, asker)
to: answers_staff = is_staff
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/whose_notes.py
```

## Typing together: rooms

When two people have one file open, their editors share a Yjs document, a **room**, carried by the collaboration service: Y-Sweet here, and Liveblocks or Y-Sweet in production. The room is for live typing. The file system is still the record: the browser stores what its person typed through the same outbox as always, and a write that came from elsewhere (a script, a restore, a tutor's applied change) is carried into the room by the server. [COLLABORATION.md](COLLABORATION.md) explains the services and how to switch between them. It also lists four rules that are easy to break from outside the room code. The first two:

```snippet
file: COLLABORATION.md
from: ## In the browser, whatever the service
to: settle, is undone by it, and what a tidy took out never comes back by it.
```

Somebody else can also rename, move or delete the file you have open. Your editor goes along with a rename or a move, and typing isn't interrupted. A deletion closes the tab, and a notice says that the file was deleted, with a button that brings it back. The workspace knows which deletions were asked for in this browser's own file list, and says nothing about those (`tree-model.ts`, `removal`).

### When the service goes away, or is changed for another

The file is what is durable; the service only carries it. A room that was open goes on taking what is typed while its service is out of reach, the file goes on being saved, and with each save the service has not confirmed the browser hands its document to the backend, for whoever opens the file next. A room the service lost is filled again when its file is opened ([COLLABORATION.md](COLLABORATION.md#when-the-service-loses-something)).

So the code has to know what the service has confirmed. Each provider answers that in its own way. For Liveblocks it is worked out here, because the answer from their own client comes a fifth of a second late, which is too late for a tab that is being closed:

```snippet
file: frontend/src/lib/workspace/collaboration/liveblocks.ts
from: * NOT THE PROVIDER'S OWN
to: */
```

Moving a deployment from one service to another makes every room anew from its file: a new **generation** of rooms ([the steps](COLLABORATION.md#changing-service)). A tab left open through the move is still in the old rooms. Before it was told so, it said "Synced", and its saves and everybody else's undid each other. Now each request says which generation the page was opened under, and a page of an earlier one is refused. It keeps what was typed on this computer's disk, reloads, and sends it:

```snippet
file: backend/utils/old_pages.py
from: async def __call__(
to: await self.app(scope, receive, send)
mark: opened_under.decode("latin-1") != serving
```

```snippet
file: frontend/src/lib/workspace/old-page.ts
from: return () => {
to: reload();
mark: keepEverythingTyped();
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/utils/__tests__/old_pages.py
cd frontend && npx vitest run src/lib/workspace/old-page.ts
DEV_ID=tour ONLY=closing,cut node e2e/browser/service-away.mjs   # a tab closed right after a key; the service, then the backend, out of reach
```

The e2e scripts for typing together open two tabs and type in both at once:

```run
DEV_ID=tour node e2e/browser/typed-at-once.mjs          # two tabs typing in one file
DEV_ID=tour node e2e/browser/code-cursors.mjs           # each sees the other's caret
DEV_ID=tour PEOPLE=3 node e2e/browser/storm.mjs         # three tabs, every file kind, random edits
```
