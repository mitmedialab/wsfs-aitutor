from typing import List, Optional, TypeVar

# Create a type variable to represent any type
T = TypeVar('T')


def filter_none(items: List[Optional[T]]) -> List[T]:
    return [item for item in items if item is not None]
