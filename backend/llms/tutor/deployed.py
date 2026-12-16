"""The one tutor this deployment answers with.

ITS OWN MODULE SO THAT EVERY PLACE ASKS IT THE SAME QUESTIONS. The tutor's
routes (`routes.py`, through `get_answering`) are what actually put questions
to a model; `routes/workspace/endpoints.py` asks it which models exist and
which thinking levels each of them offers, so that a workspace can be told on
the way in rather than having to go and find out.

WHY NOT IN `llm.py`. Because building it builds the provider clients, which
want their keys, and `llm.py` is also imported by things that only need its
types and helpers -- and because a second `Tutor()` built somewhere else would
be a second answer to "what is on offer" that nothing keeps in step with the
first.

WHY THE FRONT END DOES NOT ASK. Which levels a model has is settled before
anybody opens a workspace, and the workspace load already carries everything
else a session needs to start. Sending it there costs one field and saves a
round trip, a loading state, and a control that cannot be drawn until it
arrives. See `Workspace.svelte`.
"""

import os

from llms.tutor.llm import Tutor

TUTOR = Tutor(model=os.getenv("TUTOR_MODEL") or None)
"""Cheap to hold: the provider clients underneath it are module-level and
shared, so this is a catalogue and a default, not a connection."""
