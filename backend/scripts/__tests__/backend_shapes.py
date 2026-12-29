"""`hocuspocus/test/backend-shapes.json` says what the backend and the
documents' host send each other, as the backend's classes say it now."""

import pytest

from scripts import write_backend_shapes


@pytest.mark.skipif(
    not write_backend_shapes.WHERE.parent.is_dir(), reason="the host is not here (the test image holds the backend alone)"
)
def test_the_host_s_tests_are_held_to_the_shapes_as_they_are():
    assert write_backend_shapes.WHERE.is_file(), "run `python -m scripts.write_backend_shapes`"
    written = write_backend_shapes.WHERE.read_text(encoding="utf-8")
    assert written == write_backend_shapes.describe(), "run `python -m scripts.write_backend_shapes`"
