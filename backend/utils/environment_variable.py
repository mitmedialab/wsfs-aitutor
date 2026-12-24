from dotenv import load_dotenv

test_override = False
"""Set by the tests (`conftest.py`): a missing variable is then not an error."""

load_dotenv()


def set_test_override(value: bool):
    """Turn `test_override` on or off."""
    global test_override
    test_override = value


