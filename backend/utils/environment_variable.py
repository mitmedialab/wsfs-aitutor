import os
from dotenv import load_dotenv
from mode import dev_mode

test_override = False

load_dotenv()


def set_test_override(value: bool):
    global test_override
    test_override = value


def get_required_in_production_optional_in_development(name: str, *, override: bool = False) -> str:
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
