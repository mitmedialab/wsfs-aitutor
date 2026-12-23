"""The student's browser, for the tools the server sends it.

`show_lines`, `propose_edit` and `create_file` answer exactly as
`carryOutOnCode` in `frontend/src/lib/tutor/code.svelte.ts` does -- the same
checks (`placeOf`: the text to find must be there once, overlaps counted) and
the same words, since those words are what the model reads and reacts to. With
the student's "Edits on" switch (`consent`) a change is made at once, and the
runner saves it so the next question's snapshot has it.

`run_python` and `run_file` run nothing unless `EVAL_RUN_PYTHON=subprocess`:
code a model wrote is not run on a CI host by default. Without it the tool
answers as a browser that could not run it, which the model can work around.
With it, `run_python` runs in a subprocess with CPU and memory limits and a
timeout -- not a sandbox.

`edit_document` is offered, as the page offers it to a student who has not let
the tutor change their files; making the edits is the editors' own code, which
the browser scripts test. `view_document` is not simulated.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from typing import Any


def place_of(text: str, find: str) -> int | str:
    """`placeOf` in `code.svelte.ts`, word for word."""
    if find == "":
        return "There is no text to find: give the exact lines to replace."
    first = text.find(find)
    if first == -1:
        return (
            "The text to find is not in the file exactly as given. It must match character for "
            "character, indentation included and without line numbers."
        )
    count, at = 1, text.find(find, first + 1)
    while at != -1:
        count += 1
        at = text.find(find, at + 1)
    if count > 1:
        return f"The text to find is in the file {count} times. Include a neighboring line so that it is there once."
    return first


def _resolve(files: dict[str, str], raw: Any) -> str | dict[str, Any]:
    target = str(raw or "").strip()
    while target.startswith("./"):
        target = target[2:]
    target = target.strip("/")
    if not target:
        return _fail("Give a file's path.")
    if target in files:
        return target
    ending = [one for one in files if one.endswith("/" + target)]
    if len(ending) == 1:
        return ending[0]
    if ending:
        return _fail(f"More than one file is called that: {', '.join(sorted(ending))}. Give the whole path.")
    return _fail(f"There is no file {target} in the workspace.")


def _fail(text: str) -> dict[str, Any]:
    return {"ok": False, "text": text, "images": []}


def _line_at(text: str, offset: int) -> int:
    return text[:offset].count("\n") + 1


@dataclass
class Browser:
    """The student's tab: their files as their editor has them, and the switch."""

    files: dict[str, str]
    consent: bool = False
    changed: dict[str, str] = field(default_factory=dict)
    """Files changed here since the last save: the runner saves them."""
    shown: list[tuple[str, int, int]] = field(default_factory=list)

    def carry_out(self, name: str, tool_input: dict[str, Any]) -> dict[str, Any]:
        if name == "create_file":
            return self._create(tool_input)
        if name == "edit_document":
            return self._offer_edits(tool_input)
        if name in ("show_lines", "propose_edit"):
            match = _resolve(self.files, tool_input.get("path"))
            if isinstance(match, dict):
                return match
            text = self.files[match]
            if name == "show_lines":
                return self._show(match, text, tool_input)
            return self._propose(match, text, tool_input)
        if name in ("run_python", "run_file"):
            return self._run(name, tool_input)
        return _fail(f"Unknown tool: {name}")

    def _offer_edits(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        path = str(tool_input.get("file_path") or "") or (next(iter(self.files)) if len(self.files) == 1 else "")
        match = _resolve(self.files, path)
        if isinstance(match, dict):
            return match
        if not tool_input.get("edits"):
            return _fail("No edits were given.")
        if self.consent:
            return _fail("The stand-in browser cannot make a document's changes, only offer them.")
        return {
            "ok": True,
            "text": f"Offered to the student as a card with Apply and Dismiss: nothing in {match} has changed yet. "
            "If they apply it, you will see it in what is on their screen with their next message; until then, do not build on it.",
            "images": [],
            "data": {"status": "proposed", "path": match},
        }

    def _show(self, path: str, text: str, tool_input: dict[str, Any]) -> dict[str, Any]:
        total = 0 if text == "" else len(text.rstrip("\n").split("\n"))
        start = max(1, int(tool_input.get("start_line") or 1))
        end = min(total, max(start, int(tool_input.get("end_line") or start)))
        if start > total:
            return _fail(f"{path} has only {total} line{'' if total == 1 else 's'}.")
        self.shown.append((path, start, end))
        return {"ok": True, "text": f"Showing {path}, lines {start}-{end}, highlighted on the student's screen.", "images": [], "data": {"path": path, "start": start, "end": end}}

    def _propose(self, path: str, text: str, tool_input: dict[str, Any]) -> dict[str, Any]:
        find = str(tool_input.get("find") or "").replace("\r\n", "\n")
        replace = str(tool_input.get("replace") or "").replace("\r\n", "\n")
        if find == replace:
            return _fail("That change would leave the file as it is.")
        at = place_of(text, find)
        if isinstance(at, str):
            return _fail(f"{at} Read {path} again and copy the lines from it.")
        line = _line_at(text, at)
        if self.consent:
            self.files[path] = text[:at] + replace + text[at + len(find) :]
            self.changed[path] = self.files[path]
            return {
                "ok": True,
                "text": f"Changed {path} at line {line}: the student lets you change their files without asking. One Ctrl-Z takes it back.",
                "images": [],
                "data": {"status": "applied", "path": path, "line": line},
            }
        return {
            "ok": True,
            "text": f"Offered to the student as a card with Apply and Dismiss (at line {line} of {path}). Nothing has changed yet, and you will not be told whether they apply it.",
            "images": [],
            "data": {"status": "proposed", "path": path, "line": line},
        }

    def _create(self, tool_input: dict[str, Any]) -> dict[str, Any]:
        path = str(tool_input.get("path") or "").strip().lstrip("./").lstrip("/")
        if not path or any(part in ("", ".", "..") for part in path.split("/")):
            return _fail(f"{tool_input.get('path')!r} cannot be a file's path.")
        if path in self.files:
            return _fail(f"{path} already exists. Offer a change to it with propose_edit instead.")
        if self.consent:
            self.files[path] = str(tool_input.get("content") or "")
            self.changed[path] = self.files[path]
            return {"ok": True, "text": f"Made {path}: the student lets you change their files without asking. They can delete it.", "images": [], "data": {"status": "applied", "path": path}}
        return {"ok": True, "text": "Offered to the student as a card with Create and Dismiss. Nothing has been made yet, and you will not be told whether they make it.", "images": [], "data": {"status": "proposed", "path": path}}

    def _run(self, name: str, tool_input: dict[str, Any]) -> dict[str, Any]:
        if os.environ.get("EVAL_RUN_PYTHON") != "subprocess" or name != "run_python":
            return _fail("The student's browser could not run Python just now. Carry on without running it.")
        with tempfile.TemporaryDirectory() as folder:
            for path, text in self.files.items():
                target = os.path.join(folder, path)
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with open(target, "w") as out:
                    out.write(text)
            try:
                done = subprocess.run(
                    [sys.executable, "-I", "-c", _LIMITS + str(tool_input.get("code") or "")],
                    cwd=folder,
                    capture_output=True,
                    text=True,
                    timeout=15,
                    env={"PATH": "/usr/bin:/bin"},
                )
            except subprocess.TimeoutExpired:
                return _fail("Printed nothing.\nError: stopped after 15 seconds.")
        lines = [f"Printed:\n{done.stdout[:8000]}" if done.stdout else "Printed nothing."]
        if done.returncode != 0:
            lines.append(f"Error: {done.stderr[-4000:]}")
        lines.append("No figures.")
        return {"ok": done.returncode == 0, "text": "\n".join(lines), "images": []}


_LIMITS = "import resource\nresource.setrlimit(resource.RLIMIT_CPU, (10, 10))\nresource.setrlimit(resource.RLIMIT_AS, (512 * 2**20, 512 * 2**20))\ndel resource\n"
