import os
from dotenv import load_dotenv
from typing import Protocol, Union, Literal


class Config(Protocol):
    DB_USER: str
    DB_PASSWORD: str
    DB_HOST: str
    DB_NAME: str


class LocalConnectionConfig:
    """Configuration class for local database connection."""

    DB_USER: str = "postgres"
    DB_PASSWORD: str = "postgres"
    DB_HOST: str = "localhost:5556"
    DB_NAME: str = "postgres"


class ConfigFromEnvironment:
    """Configuration class for database connection from environment variables."""
    load_dotenv()

    DB_USER = os.getenv("DB_USER", LocalConnectionConfig.DB_USER)
    DB_PASSWORD = os.getenv("DB_PASSWORD", LocalConnectionConfig.DB_PASSWORD)
    DB_HOST = os.getenv("DB_HOST", LocalConnectionConfig.DB_HOST)
    DB_NAME = os.getenv("DB_NAME", LocalConnectionConfig.DB_NAME)


class CustomConfig:
    """Custom configuration class for database connection."""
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


def config_to_url(config: Config, addon: PostgresAddOn = 'asyncpg') -> str:
    driver = '' if addon is None else f'+{addon}'
    return f"postgresql{driver}://{config.DB_USER}:{config.DB_PASSWORD}@{config.DB_HOST}/{config.DB_NAME}"
