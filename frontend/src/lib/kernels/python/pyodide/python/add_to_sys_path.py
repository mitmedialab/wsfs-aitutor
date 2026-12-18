import sys


def add_to_sys_path(path: str):
    """Put `path` first on sys.path, moving it there if it is already on it.

    NOTHING IS WRITTEN. This used to write an empty `__init__.py` into every
    folder it was given, and the kernel's files are the student's: each run
    left one at the top of their work, and one in each folder from the run
    file's up, which their file tree showed and the server kept.

    No import needs one. A folder on a path entry without `__init__.py` is a
    namespace package, so `from folder import module` and
    `import folder.module` work as they do in Python on a desktop. And a
    namespace package gives way to a module or package of the same name
    elsewhere on sys.path, where an `__init__.py` made the student's folder
    win over it: a folder named `statistics`, run in, then hid the standard
    library's.
    """
    if path in sys.path:
        sys.path.remove(path)
    sys.path.insert(0, path)
