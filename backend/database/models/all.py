# The table registry: every table the app owns, imported for its side effect of
# registering on `SQLModel.metadata` (see `metadata.py`, which holds the registry
# itself). `alembic/env.py` imports this so that a migration sees every table,
# and `routes/dev.py` looks models up in it by name.
import database.models.metadata

from database.models.agent_token import AgentToken  # noqa: F401
from database.models.auth import *
from database.models.course_enrollment import *
from database.models.course_activity import *
from database.models.course import *
from database.models.file_system import *
from database.models.relationships import *
from database.models.user import *
from database.models.workspace_subscription import *
from database.models.workspace import *

# The file system's tables, and the tutor's beside them. Imported for their
# side effect: registering the tables, so that alembic sees every one.
import wsfs.models  # noqa: F401
import llms.tutor.models  # noqa: F401
# LTI 1.3: the LMSs registered to launch this app, and what their launches left.
import lti.models  # noqa: F401
