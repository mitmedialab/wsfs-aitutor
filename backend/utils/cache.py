from collections import OrderedDict
from typing import Generic, Hashable, Optional, TypeVar, List

T = TypeVar("T")

cache_registry: List["LruCache"] = []
"""Every cache made, so `LruCache.Bust_All` can empty them."""


class LruCache(Generic[T]):
    """A per-process cache holding at most `capacity` entries, dropping the
    least recently used (after https://jellis18.github.io/post/2021-11-25-lru-cache/).

    Nothing expires: an entry stands until it is pushed out, replaced, or the
    cache is cleared. A model's cache of a column the app can change must be
    updated where the change is made.
    """

    def __init__(self, capacity: int):
        self.capacity = capacity
        self.__cache: OrderedDict[Hashable, T] = OrderedDict()
        cache_registry.append(self)

    def has(self, key: Hashable) -> bool:
        """Whether `key` is held. Doesn't count as a use."""
        return key in self.__cache

    def get(self, key: Hashable) -> Optional[T]:
        """The value held for `key`, or None; a held None looks the same, so
        ask `has` first."""
        if not self.has(key):
            return None
        self.__cache.move_to_end(key)
        return self.__cache[key]

    def get_or_throw(self, key: Hashable) -> T:
        """The value held for `key`, or `KeyError`."""
        if not self.has(key):
            raise KeyError(f"Key {key} not found in cache.")
        self.__cache.move_to_end(key)
        return self.__cache[key]

    def insert(self, key: Hashable, value: T) -> None:
        """Hold `value` for `key`, as the most recently used, dropping the
        least recently used if the cache is full."""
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
        """Drop every entry."""
        self.__cache.clear()

    @classmethod
    def Bust_All(cls) -> None:
        """Empty every cache in the process."""
        for cache in cache_registry:
            cache.clear()
