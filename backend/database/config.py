"""Where the database is: `DB_USER`, `DB_PASSWORD`, `DB_HOST` (`host:port`)
and `DB_NAME`."""

import os
from dotenv import load_dotenv
from typing import Protocol, Union, Literal


class Config(Protocol):
    DB_USER: str
    DB_PASSWORD: str
    DB_HOST: str
    DB_NAME: str


class LocalConnectionConfig:
    """The defaults: the development stack's database on `localhost:5556`."""

    DB_USER: str = "postgres"
    DB_PASSWORD: str = "postgres"
    DB_HOST: str = "localhost:5556"
    DB_NAME: str = "postgres"


class ConfigFromEnvironment:
    """The `DB_*` environment variables (and `.env`), each defaulting to
    `LocalConnectionConfig`'s. Read once, when this module is imported."""
    load_dotenv()

    DB_USER = os.getenv("DB_USER", LocalConnectionConfig.DB_USER)
    DB_PASSWORD = os.getenv("DB_PASSWORD", LocalConnectionConfig.DB_PASSWORD)
    DB_HOST = os.getenv("DB_HOST", LocalConnectionConfig.DB_HOST)
    DB_NAME = os.getenv("DB_NAME", LocalConnectionConfig.DB_NAME)


class CustomConfig:
    """A connection given in code, as a test gives one."""
    DB_USER: str
    DB_PASSWORD: str
    DB_HOST: str
    DB_NAME: str

    def __init__(self, DB_USER: str, DB_PASSWORD: str, DB_HOST: str, DB_NAME: str):
        self.DB_USER = DB_USER
        self.DB_PASSWORD = DB_PASSWORD
        self.DB_HOST = DB_HOST
        self.DB_NAME = DB_NAME


PostgresAddOn = Union[Literal['asyncpg'], Literal['psycopg'], None]
"""The driver in a SQLAlchemy url; None for SQLAlchemy's default."""


def config_to_url(config: Config, addon: PostgresAddOn = 'asyncpg') -> str:
    """A SQLAlchemy url, password and all: never log it as it is."""
    driver = '' if addon is None else f'+{addon}'
    return f"postgresql{driver}://{config.DB_USER}:{config.DB_PASSWORD}@{config.DB_HOST}/{config.DB_NAME}"
