"""The one tutor this deployment answers with.

ITS OWN MODULE SO THAT EVERY PLACE ASKS IT THE SAME QUESTIONS. The tutor's
routes (`routes.py`, through `get_generations`) are what actually put questions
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

import logging
import os

import mode
from llms import deciders
from llms.tutor import limits, prefill
from llms.tutor.llm import Tutor

TUTOR = Tutor(model=os.getenv("TUTOR_MODEL") or None)
"""Cheap to hold: the provider clients underneath it are module-level and
shared, so this is a catalog and a default, not a connection."""


def _prefill_settings() -> prefill.Settings:
    """`TUTOR_PREFILL_MODEL` (`deciders.from_setting`), with
    `TUTOR_PREFILL_DEADLINE_MS` and `TUTOR_PREFILL_THRESHOLD` when set.

    UNSET, IT IS OPENROUTER'S (`deciders.DEFAULT`) whenever
    `OPENROUTER_API_KEY` is set, and otherwise none; `off` turns it off. Not
    in the test suite (`ENVIRONMENT=test`), whose questions must not reach a
    service, whatever keys `backend/.test.env` holds for the evaluations.

    A decider that cannot be asked -- its key is not set, nobody serves its
    model -- is logged and left out: the tutor answers with the rule alone,
    as it did before there were deciders."""
    default = deciders.DEFAULT if os.getenv("OPENROUTER_API_KEY") and not mode.test_mode else ""
    setting = os.getenv("TUTOR_PREFILL_MODEL", default)
    try:
        decider = deciders.from_setting(setting)
    except deciders.DecisionError as reason:
        logging.getLogger(__name__).warning("TUTOR_PREFILL_MODEL=%s is not used: %s", setting, reason)
        decider = None
    deadline = os.getenv("TUTOR_PREFILL_DEADLINE_MS")
    threshold = os.getenv("TUTOR_PREFILL_THRESHOLD")
    return prefill.Settings(
        decider=decider,
        deadline=int(deadline) / 1000 if deadline else prefill.DEADLINE_SECONDS,
        threshold=float(threshold) if threshold else prefill.THRESHOLD,
    )


LIMITS = limits.from_environment()
"""What the tutor may spend here (`limits.py`)."""


PREFILL = _prefill_settings()
"""How every question is prefilled (`prefill.py`): the rule, and the decider
`TUTOR_PREFILL_MODEL` names, if any."""
