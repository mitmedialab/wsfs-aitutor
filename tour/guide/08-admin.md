# The platform admin: courses, people and activities
<!-- nav: Admin -->

```video
name: admin-sets-up-a-course
poster: 28
caption: The platform admin makes a course, adds three students to it in one go, and gives it an activity, each through one panel of /admin. Each answer is listed on the right.
```

Try it with `tour/demo.sh state admin`. The development seed makes `admin@example.edu` a platform admin.

`/admin` is a list of **panels**. Each one is a small Svelte component: some fields, and one button that calls one route. A platform admin sees all of them. Course staff see the course and activity panels, and the routes behind them answer only for the courses that person staffs.

## A panel, whole

Here is the entire "New course" panel. `request` is the typed client from the first chapter, and `addHistory` lists the answer on the right:

```snippet
file: frontend/src/routes/(admin)/admin/panels/CreateCourse.svelte
from: <script lang="ts">
to: </Executor>
```

The route checks that the caller is a platform admin through its dependency (`PlatformAdminIDDependency`), makes the course, and writes the course's first `settings.json`:

```snippet
file: backend/routes/admin/course.py
from: @router.post("/course/create", operation_id="create.course")
to: return CreateCourse.Response(id=encode_uuid(course.id))
mark: PlatformAdminIDDependency
mark: settings_files.ensure(
```

Every panel is listed in one catalog, keyed by component name. That name is also what `?panel=` takes, so `/admin?panel=ActivityFiles` opens that panel directly:

```snippet
file: frontend/src/routes/(admin)/admin/catalog.ts
from: export const PANELS = {
to: component: ActivityFiles,
```

Which panels a person is offered is one function and its tests. The server refuses the rest anyway: this only keeps staff from seeing buttons that would answer 403.

```snippet
file: frontend/src/routes/(admin)/admin/offered.ts
from: export const PLATFORM_ONLY = [
to: platformAdmin ? [...names] : names.filter((name) => !platformOnly.has(name));
```

## Doing it twice is safe

Admin actions get double-clicked, retried, and raced by an LMS launching the same person. Enrolling is one statement that inserts or updates, so four at once leave one row with the last role:

```snippet
file: backend/routes/admin/user.py
from: # One statement, so two enrollments at once
to: ).one()[0]
mark: on_conflict_do_update
```

```snippet
file: backend/routes/__tests__/double_submit.py
from: async def test_enrolling_twice_at_once_enrolls_once_with_the_last_role(
to: assert roles == ["instructor"]
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/double_submit.py
cd frontend && npx vitest run "src/routes/(admin)/admin/offered.ts"
DEV_ID=tour node e2e/browser/course-roles.mjs   # an instructor of one course who is a student in another
```

`course-roles.mjs` is the one to read if you touch roles. A platform admin makes two courses through the panels. Then it checks, in real browsers, what an instructor of one course (who is a student in the other) is offered, allowed and refused.

## The rule behind every "may they?"

Roles belong to a course: `student`, `assistant` or `instructor`. On top of that, a user may be a platform admin. `backend/routes/roles.py` answers every question about them, such as `require_may_open` from the first chapter. People and courses are explained in [CONCEPTS.md](CONCEPTS.md#people-and-courses), and `roles.py`'s own tests are in `backend/routes/__tests__/roles.py`:

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/roles.py
```
