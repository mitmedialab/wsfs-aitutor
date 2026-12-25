# Changing the schema of a deployment that holds a term of student work

`alembic/versions/initial.py` was the last squash, on 2026-12-23, before any deployment held a
row: it folded in every revision there had been, the last of them `0009_rooms_have_other_names`. From the first deployment on, history is append-only: every change is a new
revision, applied by the image as it starts (`backend.Dockerfile`, `alembic upgrade head`).
`prod.sh` takes a backup before every deploy that carries a revision, and stops if it can't.

The chain is linear, one revision per change, numbered from `0001_...` after `initial`.

## The rules

1. **Never edit or squash a revision that has run anywhere.** Fix forward with a new one.
2. **One revision, one purpose**, named for what it guarantees (`0002_one_membership_each`), and its
   docstring says what it does to existing rows and why that is the right outcome.
3. **Models and migrations agree.** `database/__tests__/migrations.py::test_the_migrations_build_what_the_models_declare`
   runs upgrade, `alembic check`, downgrade, upgrade, check. A model change without a revision fails it.
4. **Every revision that touches rows gets a test of its own** in that file: build a database at the
   revision before, insert rows as the old code could have left them (including the bad ones the
   revision exists to fix), upgrade, and assert the outcome and the archive.
5. **Nothing is deleted without a copy.** Rows a migration removes or rewrites are first written,
   whole, to `migration_archive (revision, table_name, row jsonb, archived_at)`. No model owns it,
   `alembic/env.py` keeps autogenerate away from it, and no downgrade drops it.
   A new foreign key is `RESTRICT` (`ForeignKeyField`'s default), so that one `DELETE` can't take a
   term of work with it. `CASCADE` is for a row worth nothing without its parent: a cache, a
   credential, a membership, a setting.
6. **Duplicates are resolved by a stated rule, deterministically** (a ranking, ties to the smallest
   id), never by "whichever the scan meets first".
7. **Expand, then contract, across releases.** Add the new column or table (nullable or with a
   default) in one release; backfill and switch the code in the same or the next; drop or tighten
   the old shape only in a later release, once no running code reads it. A deploy runs the new
   migration while the old process may still be answering for a few seconds.
8. **No long locks while a class is typing.** Each revision sets `lock_timeout` (5 s) so it fails
   fast instead of queueing every save behind it. Constraints and indexes on big tables (the `wsfs_*`
   logs, `wsfs_chat_*`) are built `CONCURRENTLY` in an autocommit block
   (`with op.get_context().autocommit_block(): op.create_index(..., postgresql_concurrently=True)`),
   then attached (`ALTER TABLE ... ADD CONSTRAINT ... UNIQUE USING INDEX ...`). Backfills of big
   tables run in batches, outside the revision if they take minutes.
   Each revision is a transaction of its own (`alembic/env.py`), so one that fails leaves those before
   it done. An autocommit block commits what came before it in its own revision, so a revision with one
   must be safe to run again from the start: `if_not_exists`, `if_exists`.
9. **Downgrades restore the schema, not the data**, and must never destroy data an upgrade kept.
   `prod.sh --previous` runs them, after a backup, to start the version before on this database.
   The real way back from a bad migration is the backup taken before the deploy (`restore.sh`;
   DEPLOY.md, "Restoring one"), checked beforehand on a scratch server.
10. **Deploy outside class hours**, and read the revision's docstring before deploying it.

## Worked example: `0002_one_membership_each` (audit finding D7)

Squashed into `initial` since, with its test; both are in the history before the squash
(`git log -- backend/alembic/versions/0002_one_membership_each.py`), and it is still the model to
follow for a revision that rewrites rows.

`course_enrollments`, `workspace_subscriptions` and the two activity-block tables had no
uniqueness; a double click stored two rows, and every later `.one()` answered 500. The revision:

- archives, then deletes, every duplicate but one per `(user, course)`, `(workspace, user)`,
  `(activity, role)`, `(activity, user)`, by **least privilege**: an enrollment keeps its lowest
  role (student < assistant < instructor), a subscription keeps the guest-link one (it lapses when
  the link is revoked), a block is a block; ties to the smallest id. The old code read these rows
  with an unordered `.first()`, so no survivor is "what the app meant"; for authorization rows the
  safe default is the one that grants least, and an admin re-grants a role in one click;
- prints how many rows each table lost, and an admin reviews who changed:
  `SELECT row->>'user_id' AS person, row->>'course_id' AS course, row->>'role' AS removed_role
   FROM migration_archive WHERE revision = '0002_one_membership_each' AND table_name = 'course_enrollments';`
- adds a unique index on each (named `ix_<table>_one_per_...`, as `ix_workspaces_one_work` is);
- was tested by `test_one_membership_each_keeps_the_least_privileged_duplicate_and_archives_the_rest`,
  on a database at `initial` holding three enrollments, two subscriptions and two of each block; the test left with the file.

The code that made the duplicates changed with it: joins, enrollments (admin and LTI launch),
guest-link redemptions and blocks are each one `INSERT ... ON CONFLICT` (`routes/workspace/endpoints.py`,
`routes/admin/user.py`, `lti/people.py`, `routes/workspace/guest_links.py`, `routes/admin/activity.py`),
tested by `routes/__tests__/double_submit.py`.
