"""The scenarios against real models: what the owner runs before and after a change.

    EVAL_MODELS=claude-sonnet-5,gpt-5.6-terra,gemini-3.8-flash,moonshotai/kimi-k3 \
    EVAL_JUDGE=claude-sonnet-5 EVAL_REPEATS=3 EVAL_REPORT_DIR=evals-out \
    pytest llms/tutor/evals/__tests__/live.py

Needs the keys of every provider named (`.env.example`); skipped otherwise.

`EVAL_PREFILL=before;rule;jev;claude-haiku-5-5` runs everything once per
prefill, separated by semicolons (`prefill.settings_named`): `before` as it
was before the prefill, `rule` the rule alone, any other a decider with the
rule. The report's first table then compares their rounds, reads, tokens
and time per turn, and `reading.md` beside it says what each read was of and
whether the prefill could have sent it (`evals/reading.py`). Without it, the deployment's own (`TUTOR_PREFILL_MODEL`).
For each model, each scenario is run `EVAL_REPEATS` times (models are not
deterministic: one pass proves little), the judge model scores the rubric,
and one report is written for the whole run. `EVAL_RECORD=dir` keeps a
cassette per run, which `EVAL_REPLAY=dir` plays back without keys (CI).

THE TEST FAILS when a hard check fails more often than `EVAL_MAX_FAIL_RATE`
(default 0: any failure fails the run). Rubric scores are reported, never
gated, until a teacher has checked the judge against their own scoring.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from conftest import TestClient, TestSession
from database.root import Database
from llms.tutor import prefill
from llms.tutor.evals import reading, report
from llms.tutor.evals.judge import ModelJudge, NoJudge
from llms.tutor.evals.models import Recorder, Replayer, live_tutor
from llms.tutor.evals.runner import run_scenario
from llms.tutor.evals.scenario import load_all

MODELS = [one for one in os.environ.get("EVAL_MODELS", "").split(",") if one]
REPLAY = os.environ.get("EVAL_REPLAY")
pytestmark = pytest.mark.skipif(not MODELS and not REPLAY, reason="EVAL_MODELS (with keys) or EVAL_REPLAY to run")


async def test_every_model_on_every_scenario(test_session: TestSession, test_client: TestClient, test_db: Database):
    repeats = int(os.environ.get("EVAL_REPEATS", "1"))
    record = os.environ.get("EVAL_RECORD")
    judge = ModelJudge(live_tutor(os.environ["EVAL_JUDGE"])) if os.environ.get("EVAL_JUDGE") else NoJudge()
    prefills = [
        (name, prefill.settings_named(name)) for name in os.environ.get("EVAL_PREFILL", "").split(";") if name.strip()
    ] or [None]
    results = []
    for model in MODELS or ["replay"]:
        for prefilling in prefills:
            for scenario in load_all():
                for repeat in range(repeats):
                    label = model.replace("/", "_") + (f"-{prefilling[0].replace('/', '_')}" if prefilling else "")
                    cassette = Path(REPLAY or record or ".") / f"{label}-{scenario.name}-{repeat}.json"
                    recorder = None if REPLAY else Recorder(live_tutor(model))
                    if recorder is None:
                        make = lambda: Replayer(cassette)  # noqa: E731
                    else:
                        make = lambda: recorder  # noqa: E731
                    results.append(await run_scenario(scenario, make, test_session, test_client, judge, prefilling))
                    if record and recorder is not None:
                        recorder.save(cassette)
    folder = Path(os.environ.get("EVAL_REPORT_DIR", "evals-out"))
    page = report.write(results, folder, "live")
    (folder / "reading.md").write_text((await reading.report(test_db.engine)).as_text(each=True))
    failing = [r for r in results if not r.passed]
    allowed = float(os.environ.get("EVAL_MAX_FAIL_RATE", "0"))
    assert len(failing) <= allowed * len(results), f"{len(failing)}/{len(results)} runs failed a hard check; see {page}"
