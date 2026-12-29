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


def test_the_example_token_is_one_that_the_backend_signs_and_says_what_is_written_beside_it():
    """The host's tests read it with the host's own code: the two agree, or a
    page's token opens nothing."""
    import hashlib
    import hmac
    import json
    from base64 import urlsafe_b64decode, urlsafe_b64encode

    examples = write_backend_shapes.give_examples()
    said, signature = examples["token"].split(".")
    assert json.loads(urlsafe_b64decode(said + "=" * (-len(said) % 4))) == examples["pass"]
    signed = hmac.digest(examples["secret"].encode(), said.encode(), hashlib.sha256)
    assert signature == urlsafe_b64encode(signed).decode().rstrip("=")
    assert examples["pull"] == {} and examples["close"] == [{"user": None}, {"user": examples["pass"]["user"]}]
