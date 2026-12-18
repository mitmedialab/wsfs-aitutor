"""Which kind of process this is, from `ENVIRONMENT`, read once at import."""

import os


dev_mode = os.environ.get("ENVIRONMENT") == "development"
"""`ENVIRONMENT=development`: `/dev` is mounted, the seed runs at startup,
a missing `JWT_SECRET_KEY` falls back to a public one, and an LMS may be
registered at a plain-http address."""
test_mode = os.environ.get("ENVIRONMENT") == "test"
"""`ENVIRONMENT=test`, as the test stack sets it: the built frontend is not
served, and a missing `JWT_SECRET_KEY` falls back to a public one."""
