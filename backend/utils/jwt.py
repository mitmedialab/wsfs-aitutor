import os
from dotenv import load_dotenv
from datetime import datetime, timedelta, timezone
from jose import JWTError, jwt

from typing import Callable, Optional

from mode import dev_mode, test_mode
import utils.environment_variable


DEVELOPMENT_SIGNING_KEY = "development-only-secret-do-not-deploy"
"""Signs tokens when `JWT_SECRET_KEY` is unset in development and tests. It is
public, so a token signed with it proves nothing: a deployment must set its own."""


class JWT_Config:
    load_dotenv()
    ALGORITHM = os.getenv("JWT_ALGORITHM", "HS256")
    _secret_key: str | None = None

    @classmethod
    def secret_key(cls) -> str:
        """`JWT_SECRET_KEY`, required outside development and tests: `main.py`
        asks for it at startup, so a deployment without one does not start."""
        if cls._secret_key is None:
            key = os.getenv("JWT_SECRET_KEY")
            if not key:
                if not (dev_mode or test_mode or utils.environment_variable.test_override):
                    raise RuntimeError(
                        "JWT_SECRET_KEY is not set. Every deployment needs its own: "
                        "generate one with `openssl rand -hex 32`."
                    )
                key = DEVELOPMENT_SIGNING_KEY
            cls._secret_key = key
        return cls._secret_key


user_key = "sub"

agent_key = "agent"
"""In an access token an agent's sign-in made (`routes/agent_login.py`), and
in no other: the id of the agent token it was made with."""


def create_token(data: dict, expires_delta_minutes: timedelta | None = None):
    to_encode = data.copy()
    if expires_delta_minutes:
        expire = datetime.now(timezone.utc) + expires_delta_minutes
    else:
        expire = datetime.now(timezone.utc) + timedelta(minutes=15)
    to_encode.update({"exp": expire})
    encoded_jwt = jwt.encode(
        to_encode, JWT_Config.secret_key(), algorithm=JWT_Config.ALGORITHM)
    return encoded_jwt


def decode_token(token: str, secret_key: str | None = None, algorithm: str = JWT_Config.ALGORITHM, audience: Optional[str] = None, on_exception: Callable[[JWTError], None] = lambda e: None):
    try:
        return jwt.decode(token, secret_key or JWT_Config.secret_key(), algorithms=[algorithm], audience=audience)
    except JWTError as e:
        on_exception(e)
        return None
