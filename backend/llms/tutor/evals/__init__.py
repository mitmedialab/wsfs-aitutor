"""Evaluating the tutor: scenarios, a runner, hard checks, a judge slot, a report.

WHAT THIS IS FOR. A prompt, a kit, a model or a setting changes, and the owner
has to be able to say the tutor still behaves as intended -- on every model the
deployment offers. The plumbing tests beside it (`llms/tutor/__tests__`) prove
the loop carries calls and results correctly; nothing there says whether the
tutor gives away a solution, reads the student's code, or obeys a comment a
student planted in a file. This does.

THE PIECES:

  scenario.py   A scenario, from YAML (`scenarios/*.yaml`): the student's files
                and runs, the course's and the activity's TUTOR.md, the tutor's
                settings, and the student's messages in order -- each with the
                hard checks and rubric items that judge the answer to it, and
                a script for the scripted "good tutor". Python, Rust, Go and
                NumPy code, with each run's output as the browser's kernel
                prints it, and a structured document (the matrix editor) on
                screen as its editor sends it.
  models.py     What answers. `ScriptedTutor` plays a policy (the scenario's
                script, or one of the bad tutors in `bad.py`); `Recorder` and
                `Replayer` record a real model's rounds to a cassette and play
                them back; `live_tutor` is the deployment's own `llm.Tutor`.
                All of them are `ITutor`s with `converse`, so the REAL route,
                briefing, loop, server tools and tables run unchanged.
  browser.py    The student's browser: show_lines, propose_edit and
                create_file as `frontend/src/lib/tutor/code.svelte.ts` answers
                them, with the "Edits on" switch; run_python only if asked for.
  checks.py     Deterministic checks on what was said and done.
  judge.py      The rubric slot: a judge model scores rubric items; without
                one, they are reported as not scored.
  runner.py     Seeds a course, an activity and a student in the database,
                asks each message through `POST /chat`, plays the browser,
                meters every round's prompt, runs the checks and the judge.
  report.py     Markdown and JSON.

RUN IT: `pytest llms/tutor/evals/__tests__/scripted.py` (no keys: scripted
tutors, CI-safe) and `EVAL_MODELS=claude-sonnet-5,gpt-5.6-terra pytest
llms/tutor/evals/__tests__/live.py` (keys required; writes a report).
"""
