"""
Whether a run could want matplotlib, so that a kernel for programs that
cannot starts without it.

With what it needs, matplotlib is two thirds of what a first run downloads
(12 MB of 18) and most of what starting a kernel computes, and every run
has a kernel of its own. A first course's programs mostly never plot.

SAID TOO OFTEN RATHER THAN TOO RARELY. A yes that was not needed costs what
every kernel used to cost; a wrong no breaks a program that works. So it is a
yes for anything in any program of the workspace, whether or not the run
reaches it (a tester may run a file no import names), that is

  * a name matplotlib's patch leaves defined for every program, or a package
    that comes with it, written anywhere at all: `plt.plot(...)` with no
    import works, and so does `exec("import numpy")`;
  * an import of anything that is neither Python's own nor the workspace's.
    pandas, sympy and networkx draw with matplotlib without naming it.

Read as text, not parsed: a half-written file is still a file that plots.
"""

import os
import re
import sys

_NAMES = re.compile(r"\b(matplotlib|plt|pylab|FuncAnimation|animation|Image|PIL|numpy)\b")

# `import a.b as c, d` and `from a import b`, at the start of a line (a
# notebook keeps its lines as JSON strings, so perhaps after a quote).
_IMPORT = re.compile(r"""^[ \t]*["']?[ \t]*(?:import[ \t]+([\w., \t]+)|from[ \t]+(\w+)[\w.]*[ \t]+import\b)""", re.MULTILINE)

_MODULE = re.compile(r"[\w.]+(?:\s+as\s+\w+)?")

#: Nobody's drawing depends on these, and a kernel has them without matplotlib.
_WITHOUT_IT = {"js", "pyodide", "pyodide_js", "micropip", "pytest"}


def needs_matplotlib(source: str, root: str) -> bool:
    texts = [source]
    local: set[str] = set()
    for directory, folders, files in os.walk(root):
        local.update(folders)
        for name in files:
            stem, suffix = os.path.splitext(name)
            if suffix not in (".py", ".ipynb"):
                continue
            local.add(stem)
            try:
                with open(os.path.join(directory, name), encoding="utf-8", errors="replace") as file:
                    texts.append(file.read())
            except OSError:  # gone since it was listed
                continue
    known = sys.stdlib_module_names | local | _WITHOUT_IT

    def imported(text: str):
        for several, one in _IMPORT.findall(text):
            for name in several.split(",") if several else [one]:
                # "import these numbers", in a comment's words, is no import.
                if _MODULE.fullmatch(name.strip()):
                    yield name.split()[0].split(".")[0]

    return any(_NAMES.search(text) or any(name not in known for name in imported(text)) for text in texts)
