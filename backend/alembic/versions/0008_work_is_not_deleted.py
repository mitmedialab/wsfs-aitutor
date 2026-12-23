"""0008_work_is_not_deleted: a row that holds somebody's work can't be deleted from under it

Changes the rule of every foreign key that said `ON DELETE CASCADE` to
`RESTRICT`, but for those in `MAY_GO_ALONG`: copies that are made again from
other rows, credentials, memberships, and settings. No row is changed.

Nothing in the app deletes a user, a course, an activity, a workspace or a
file. By SQL, one `DELETE FROM course_activities` took every student's
workspace, every version of every file, every run and every chat of that
activity with it, and said only `DELETE 1`. Now it is refused, and says which
table holds what. Deleting somebody's work deliberately is still possible, from
the leaves up (DEPLOY.md, "Deleting somebody's work").

Each key is made anew beside the old one, checked, and put in its place, one at
a time and outside a transaction. Checking reads the table while everybody goes
on writing. The other steps hold a lock for a moment, and wait five seconds at
most for theirs. Cut short, it is safe to run again.

Revision ID: 0008_work_is_not_deleted
Revises: 0007_rooms_have_copies
Create Date: 2026-12-23

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0008_work_is_not_deleted'
down_revision: Union[str, Sequence[str], None] = '0007_rooms_have_copies'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


MAY_GO_ALONG = {
    # Made again from the rows they were made from.
    'wsfs_heads', 'wsfs_workspace_heads', 'wsfs_text_cache', 'wsfs_refused_text_cache',
    'wsfs_rooms', 'wsfs_room_copies',
    # Rows only while an answer is being given.
    'wsfs_chat_said_so_far',
    # Credentials, and who may enter what.
    'wsfs_stream_tokens', 'agent_tokens', 'course_enrollments', 'workspace_subscriptions',
    'activity_role_access_blocks', 'activity_user_access_blocks',
    'lti_deployments', 'lti_people', 'lti_contexts', 'lti_launches',
    # Settings of a course, an activity or a workspace.
    'course_activities', 'activity_slugs', 'activity_associations', 'wsfs_watched_files', 'given_starter_files',
}
"""The tables whose rows still go with what they point at. A course with
nobody's work in it takes its activities along; one with some is held by the
workspaces."""


def _change(rule: str, was: str) -> None:
    connection = op.get_bind()
    keys = connection.execute(
        sa.text(
            "SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid) FROM pg_constraint "
            "WHERE contype = 'f' AND confdeltype::text = :was AND connamespace = current_schema()::regnamespace "
            "AND conname NOT LIKE '%\\_new' ORDER BY 1, 2"
        ),
        {"was": was},
    ).all()
    for table, name, definition in keys:
        if table in MAY_GO_ALONG or (table, name) in _RESTRICTED_BEFORE:
            continue
        spelled = definition.partition(' ON DELETE ')[0]
        op.execute(f'ALTER TABLE {table} DROP CONSTRAINT IF EXISTS "{name}_new"')
        op.execute(f'ALTER TABLE {table} ADD CONSTRAINT "{name}_new" {spelled} ON DELETE {rule} NOT VALID')
        op.execute(f'ALTER TABLE {table} VALIDATE CONSTRAINT "{name}_new"')
        # One statement, so that no moment and no interruption leaves a table
        # without its key.
        op.execute(
            f'DO $$ BEGIN ALTER TABLE {table} DROP CONSTRAINT "{name}"; '
            f'ALTER TABLE {table} RENAME CONSTRAINT "{name}_new" TO "{name}"; END $$'
        )


_RESTRICTED_BEFORE = {
    (table, f'{table}_user_id_fkey')
    for table in ('wsfs_names', 'wsfs_parentage', 'wsfs_deletions', 'wsfs_text_content', 'wsfs_blob_content')
}
"""`RESTRICT` since `initial`, and after a downgrade too."""


def upgrade() -> None:
    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '5s'")
        _change('RESTRICT', was='c')
        op.execute("RESET lock_timeout")


def downgrade() -> None:
    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '5s'")
        _change('CASCADE', was='r')
        op.execute("RESET lock_timeout")
