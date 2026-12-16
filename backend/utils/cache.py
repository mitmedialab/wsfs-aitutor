from collections import OrderedDict
from typing import Generic, Hashable, Optional, TypeVar, List

T = TypeVar("T")

cache_registry: List["LruCache"] = []


class LruCache(Generic[T]):
    """Least Recently Used (LRU) cache implementation (from: https://jellis18.github.io/post/2021-11-25-lru-cache/)"""

    def __init__(self, capacity: int):
        self.capacity = capacity
        self.__cache: OrderedDict[Hashable, T] = OrderedDict()
        cache_registry.append(self)

    def has(self, key: Hashable) -> bool:
        return key in self.__cache

    def get(self, key: Hashable) -> Optional[T]:
        if not self.has(key):
            return None
        self.__cache.move_to_end(key)
        return self.__cache[key]

    def get_or_throw(self, key: Hashable) -> T:
        if not self.has(key):
            raise KeyError(f"Key {key} not found in cache.")
        self.__cache.move_to_end(key)
        return self.__cache[key]

    def insert(self, key: Hashable, value: T) -> None:
        if len(self.__cache) == self.capacity:
            self.__cache.popitem(last=False)
        self.__cache[key] = value
        self.__cache.move_to_end(key)

    def try_insert(self, key: Hashable, value: T | None) -> None:
        """Inserts a value into the cache if it is not None."""
        self.insert(key, value) if value is not None else None

    def __len__(self) -> int:
        return len(self.__cache)

    def clear(self) -> None:
        self.__cache.clear()

    @classmethod
    def Bust_All(cls) -> None:
        for cache in cache_registry:
            cache.clear()
