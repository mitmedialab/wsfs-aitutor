import uuid
from typing import Optional
from datetime import datetime
from sqlmodel import SQLModel, Field
from sqlmodel.ext.asyncio.session import AsyncSession
from database.utils import get_all_table_names_result_from_db


async def get_all_table_names_from_db(session: AsyncSession):
    result = await get_all_table_names_result_from_db(session)
    return [name for name, in result.all()]


def random_tablename():
    """Generate a random tablename with the testable prefix."""
    return f"_{uuid.uuid4()}".replace("-", "")


class DummyWithID(SQLModel):
    """A mixin for adding a (simplistic) id to a model. Not to be used in production."""
    id: Optional[int] = Field(default=None, primary_key=True)


def dummy_time():
    """Generate a dummy datetime object."""
    return datetime.utcnow()


def dummy_uuid():
    """Generate a dummy UUID."""
    return uuid.uuid4()
