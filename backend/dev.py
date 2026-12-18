"""The development seed. `main.py` runs it at every start under
`ENVIRONMENT=development`; it must stay safe to run again (see
`__tests__/seed.py`)."""

from database.models.user import User
from database.models.course import Course
from database.models.course_activity import CourseActivity, ActivitySlug
from database.models.course_enrollment import CourseEnrollment, CourseRole
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.root import db
from routes import settings_files
from wsfs.main import place


import logging
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel
from sqlmodel import SQLModel, select

_log = logging.getLogger(__name__)

PYTHON_STARTER = '''\
# Week 1: say hello, then greet each name in turn.

def greet(name):
    return f"Hello, {name}!"


for name in ["Ada", "Grace", "Alan"]:
    print(greet(name))
'''

CPP_STARTER = '''\
// Week 1: say hello, then add up the numbers from 1 to 10.
#include <iostream>

int main() {
    std::cout << "Hello, world!" << std::endl;

    int total = 0;
    for (int i = 1; i <= 10; i++) {
        total += i;
    }
    std::cout << "1 + 2 + ... + 10 = " << total << std::endl;
    return 0;
}
'''


COURSE_NAME = "Intro to Programming"
"""The seeded course."""

USER_ROLES: dict[str, CourseRole] = {
    "admin@example.edu": "instructor",
    "student1@example.edu": "student",
    "student2@example.edu": "student",
}
"""The seeded people and their role in `COURSE_NAME`."""

PLATFORM_ADMINS = {"admin@example.edu"}
"""Which of `USER_ROLES` are also platform admins (they reach `/admin`)."""


def list_seeded_people() -> list[tuple[str, str]]:
    """`(email, who they are)` for each seeded person, in order: what the
    login page lists in development, e.g.
    `("student1@example.edu", "Student in Intro to Programming")`."""

    def about(email: str, role: CourseRole) -> str:
        if email in PLATFORM_ADMINS:
            return f"Platform admin, and {role} in {COURSE_NAME}"
        return f"{role.capitalize()} in {COURSE_NAME}"

    return [(email, about(email, role)) for email, role in USER_ROLES.items()]


async def populate_for_development():
    """A small, made-up class to develop against: one course, two activities
    (one Python, one C++, each with a starter file), a platform admin who is
    also the course's instructor, and two students.
    Every name and address here is invented. Sign in as any of them from
    `/login` in development; re-running this changes nothing that exists."""

    class DevActivity(BaseModel):
        name: str
        slug: str
        starter_path: str
        starter: str

    class DevData(BaseModel):
        course_name: str
        activities: list[DevActivity]
        user_roles: dict[str, CourseRole]
        platform_admins: set[str]

    data = DevData(
        course_name=COURSE_NAME,
        user_roles=USER_ROLES,
        platform_admins=PLATFORM_ADMINS,
        activities=[
            DevActivity(
                name="Week 1: Hello, Python",
                slug="week-1-python",
                starter_path="main.py",
                starter=PYTHON_STARTER,
            ),
            DevActivity(
                name="Week 1: Hello, C++",
                slug="week-1-cpp",
                starter_path="main.cpp",
                starter=CPP_STARTER,
            ),
        ],
    )

    models: list[SQLModel] = []

    async with db.session(force_no_expire_on_commit=True) as session:
        course = await Course(
            name=data.course_name,
            description="A made-up course to develop against.",
        ).get_or_create(
            session, lambda cls: cls.name == data.course_name
        )

        users = [
            await User(
                email=email, platform_admin=email in data.platform_admins
            ).get_or_create(session, lambda cls: cls.email == email)
            for email in data.user_roles
        ]

        course_enrollments = [
            await CourseEnrollment(
                course_id=course.id, user_id=user.id, role=role
            ).get_or_create(
                session,
                lambda cls: cls.course_id == course.id,
                lambda cls: cls.user_id == user.id,
            )
            for user, role in zip(users, data.user_roles.values())
        ]

        # Peer-to-peer, so that one student can share a workspace with another
        # (the Share button) -- which is how collaboration is tried out here.
        activities = [
            await CourseActivity(
                name=event.name,
                course_id=course.id,
                peer_to_peer=True,
            ).get_or_create(
                session,
                lambda cls: cls.course_id == course.id,
                lambda cls: cls.name == event.name,
            )
            for event in data.activities
        ]

        for event, activity in zip(activities, data.activities):
            await ActivitySlug(
                activity_id=event.id, slug=activity.slug
            ).get_or_create(session, lambda cls: cls.slug == activity.slug)

        # A person's work in an activity, which they have one of at most:
        # found by whose and where, whatever it was named when made.
        workspaces = [
            await Workspace(
                shared=False,
                activity_id=event.id,
                user_id=users[i % len(users)].id,
                name="My workspace",
            ).get_or_create(
                session,
                lambda cls: cls.kind == "work",
                lambda cls: cls.activity_id == event.id,
                lambda cls: cls.user_id == users[i % len(users)].id,
            )
            for i, event in enumerate(activities)
        ]

        # One subscription per owner, however often this runs: nothing makes
        # (workspace, user) unique, and a second row makes the workspace's
        # own lookup find two.
        for workspace in workspaces:
            assert workspace.user_id is not None
            await WorkspaceSubscription(
                workspace_id=workspace.id, user_id=workspace.user_id
            ).get_or_create(
                session,
                lambda cls: cls.workspace_id == workspace.id,
                lambda cls: cls.user_id == workspace.user_id,
            )

        # enroll admin in all courses
        admin_user = (
            await User.Get(session, lambda cls: cls.email == "admin@example.edu")
        ).one()
        for existing_course in (await session.exec(select(Course))).all():
            await CourseEnrollment(
                course_id=existing_course.id, user_id=admin_user.id
            ).get_or_create(
                session,
                lambda cls: cls.course_id == existing_course.id,
                lambda cls: cls.user_id == admin_user.id,
            )

    # Each activity's starter file, in its own files and named in its
    # settings, written as the admin, as staff would (`routes/settings_files.py`).
    # Placed only where the path is free, and named once: a second run
    # changes nothing, and nor does a change staff made since.
    for event, activity in zip(activities, data.activities):
        files = await settings_files.ensure("activity", event.id, admin_user.id)
        await place(
            workspace=files,
            files={activity.starter_path: activity.starter},
            user=admin_user.id,
            overwrite=False,
            warm=False,
        )
        starter_file_path = f"/activity/{activity.starter_path}"

        def name_starter_file(settings: dict[str, Any], starter_file_path: str = starter_file_path) -> None:
            starters = settings.get("starter_files", [])
            if not any(isinstance(entry, dict) and entry.get("path") == starter_file_path for entry in starters):
                settings["starter_files"] = [*starters, {"path": starter_file_path}]

        try:
            await settings_files.edit("activity", event.id, admin_user.id, name_starter_file)
        except HTTPException as refusal:
            # Its settings file as staff left it says what it says: the seed
            # doesn't keep the server from starting over it.
            _log.warning("%s's settings don't name its starter file: %s", activity.name, refusal.detail)
