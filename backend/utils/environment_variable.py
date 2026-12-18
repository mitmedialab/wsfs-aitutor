import os
from dotenv import load_dotenv
from mode import dev_mode

test_override = False
"""Set by the tests (`conftest.py`): a missing variable is then not an error."""

load_dotenv()


def set_test_override(value: bool):
    """Turn `test_override` on or off."""
    global test_override
    test_override = value


def get_required_in_production_optional_in_development(name: str, *, override: bool = False) -> str:
    """The environment variable `name`.

    Unset, it is None in development (with a loud print) and under test. In
    a deployment it raises `ValueError`, unless `override`, which makes it
    None there too.
    """
    value = os.environ.get(name)
    if value is None:
        if not test_override and not dev_mode:
            if override:
                return None  # type: ignore
            raise ValueError(f"Environment variable {name} is required.")
        elif dev_mode:
            print(
                f"ERROR!! Environment variable {name} is required. Not having it will cause errors.")
    return value  # type: ignore
