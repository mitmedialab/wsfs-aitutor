"""Stand-ins for the vendors' SDK clients, for the provider tests beside this.

No network anywhere: each test hands a `Vendor` the chunks one streamed
request should produce -- built with the SDK's own types, shaped like what the
real APIs sent when these were written -- and afterwards reads back the
arguments every request was made with. What a provider SENDS is the other half
of tool use, and the half a mistake hides in: the model's call arrives fine,
and the follow-up request is the one the API refuses.
"""

from __future__ import annotations

from types import ModuleType, SimpleNamespace
from typing import Any, AsyncIterator, Sequence

from pytest import MonkeyPatch

from llms.providers.base import Provider, Tool

WEATHER = Tool(
    name="weather",
    description="The weather in a city, now.",
    input_schema={
        "type": "object",
        "properties": {"city": {"type": "string"}},
        "required": ["city"],
    },
)

PIXEL = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
"""A one-pixel PNG, as a data URL -- the shape a tool's picture arrives in."""


class Vendor:
    """One fake API: answers each request with the next scripted stream, and
    remembers what it was asked. An exception in a stream is raised there."""

    def __init__(self, *streams: Sequence[Any]) -> None:
        self._streams = list(streams)
        self.requests: list[dict[str, Any]] = []
        self.endpoints: list[str] = []
        """Which of the SDK's calls each request went to, by name."""

    def at(self, endpoint: str):
        async def create(**kwargs: Any) -> AsyncIterator[Any]:
            self.endpoints.append(endpoint)
            return await self.create(**kwargs)

        return create

    async def create(self, **kwargs: Any) -> AsyncIterator[Any]:
        self.requests.append(kwargs)
        chunks = self._streams.pop(0)

        async def stream() -> AsyncIterator[Any]:
            for chunk in chunks:
                if isinstance(chunk, Exception):
                    raise chunk
                yield chunk

        return stream()

    @property
    def last(self) -> dict[str, Any]:
        return self.requests[-1]


def install(monkeypatch: MonkeyPatch, module: ModuleType, vendor: Vendor) -> None:
    """Point a provider module at `vendor`, with a key so it takes requests.

    Every SDK puts its streaming call somewhere different; this puts `vendor`
    at all of them, and each provider finds its own.
    """
    fake = SimpleNamespace(
        # Anthropic
        messages=SimpleNamespace(create=vendor.at("messages")),
        # OpenAI and OpenRouter
        chat=SimpleNamespace(completions=SimpleNamespace(create=vendor.at("chat.completions"))),
        responses=SimpleNamespace(create=vendor.at("responses")),
        # Gemini
        aio=SimpleNamespace(models=SimpleNamespace(generate_content_stream=vendor.at("generate_content_stream"))),
    )
    monkeypatch.setattr(module, "client", lambda: fake)
    monkeypatch.setattr(module, "api_key", "test-key")


async def events(provider: Provider, **request: Any) -> list[Any]:
    """Everything one request's stream yields, in order."""
    stream = await Provider.TextStream.Select(
        Provider.TextStream.Request(**request), provider
    )
    return await Provider.TextStream.Collect(stream)


def of_type(items: list[Any], kind: str) -> list[Any]:
    return [event.payload for event in items if event.type == kind]


def text_of(items: list[Any]) -> str:
    return "".join(chunk.delta for chunk in of_type(items, "chunk"))
