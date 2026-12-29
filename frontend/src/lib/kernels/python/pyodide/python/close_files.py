import gc
import io
import os
import sys


def close_files(descriptors):
    """
    Close the files that a program left open, as Python does when it exits.

    A file is written to the host when it is closed, and this Python goes on after
    the program has ended: one that a global still names, as after
    `f = open("out.txt", "w")`, would never be.
    """
    files = [one for one in gc.get_objects() if issubclass(type(one), io.IOBase)]
    # Text is held in front of the bytes, and those in front of the file: closed from the other end, both are lost.
    layers = (io.TextIOBase, io.BufferedIOBase, io.RawIOBase)
    files.sort(key=lambda one: next((n for n, layer in enumerate(layers) if isinstance(one, layer)), len(layers)))
    for file in files:
        try:
            if not file.closed and file.fileno() in descriptors:
                file.close()
        except (OSError, ValueError) as reason:
            print(f"Exception ignored while closing {getattr(file, 'name', 'a file')}: {reason!r}", file=sys.stderr)
    # What `os.open` and `os.dup` answered is a number, and no file object has it.
    for descriptor in descriptors:
        try:
            os.close(descriptor)
        except OSError:
            pass  # closed with its file object, or refused, which the host has said
