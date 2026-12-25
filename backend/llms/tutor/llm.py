"""The tutor that actually talks to a model.

The one file in `llms/tutor` that calls the providers (`llms.providers`; others
import only its `Tool` type), and the only one that knows a model exists. The
deployment builds one (`TUTOR`, in `deployed.py`) and the tutor's router holds
it inside a `Generations`; everything else here takes `ITutor` and never learns
which of them it has.

WHY A MODEL IN THIS TIER. Tutoring is a conversation, and a conversation that
pauses for a minute is not one. So the choice is the fastest model that can
still read code and be right about it, thinking as little as it is asked to --
see `THINKING_LEVELS`. Keeping the reply short is the instructions' job
(`briefing.DEFAULT_INSTRUCTIONS`, or what the course wrote instead) rather than
a token cap's -- a tutor that answers a two-line question with two pages has
misjudged the room, and the instruction not to is the one control that reads
the same to every model. What `MOST_TOKENS` is for is stopping a runaway,
identically everywhere; see it for why that distinction is worth the paragraph.

MORE THAN ONE MODEL, because a question may name the one it wants, and more
than one THINKING LEVEL, because a person waiting on an answer is the only one
who knows whether they would rather have it now or have it better. Both are
recorded -- `ChatAnswer.model` and `.thinking_level` -- which is what makes two
answers to the same question tellable apart afterwards.

WHAT A QUESTION MAY NOT DO IS NAME ANYTHING AT ALL. `OFFERS` is the whole
list, `routes.py` refuses the rest, and a caller that says nothing gets
`TUTOR_MODEL`, or else the first model offered, at that model's own default
level.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, replace
from typing import Any, AsyncIterator, Literal, Mapping, Sequence, cast

from llms import Msg, Provider
from llms.providers.base import Tool, ToolCall, openai_tool_call
from llms.providers.anthropic import AnthropicProvider
from llms.providers.base import ModelMetadata
from llms.providers.google import GoogleProvider
from llms.providers.openai import OpenAIProvider
from llms.providers.openrouter import OpenRouterProvider

from .tutor import ITutor, ChatMessage, ThinkingEffort, Usage

THINKING_LEVELS: tuple[ThinkingEffort, ...] = ("off", "low", "medium", "high")
"""Every thinking level, LEAST FIRST -- and the order is load-bearing.

It is what the panel draws its slider along, and what `nearest` walks when a
level has to be moved to one a model actually has. See `tutor.py` for the type
itself, which lives there because the rest of this package passes it around and
only this file knows what any of it means to a provider.

FOUR RATHER THAN THE UNION OF WHAT THE PROVIDERS TAKE. Between them they offer
`none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`, no two of them
the same set, and several of those distinctions are ones nobody waiting on a
tutor can feel. What a person is choosing here is how long they are willing to
wait, and four steps is as fine as that judgment gets.
"""

MODEL = "claude-sonnet-5"
"""What answers when nothing says which model should, and none is offered.

Fast enough to hold a conversation, and able to read code. Haiku answers sooner
and is worse at the part that matters here -- saying WHY something is wrong
rather than that it is. Opus is better at that and slow enough to change what
the panel is for. This is the middle, and the fallback below is what answers
when it cannot.
"""

FALLBACK = "claude-haiku-4-5-20251001"
"""Better than an apology. A tutor that is briefly less insightful is still a
tutor; one that is unavailable is a blank panel.

ONE FALLBACK FOR ALL OF THEM, deliberately: what a person asking a question
needs is an answer, and a second opinion from the same house is a likelier one
than a second attempt at a house that is down.
"""

MOST_TOKENS = 8_192
"""The most any of them may produce -- THE SAME NUMBER FOR ALL, and set
where none of them reaches it.

A GUARD RAIL, NOT A CONTROL, and the distinction is the whole point. These
answers are compared against each other, so anything that shortens one model
and not another is a difference in the MEASUREMENT rather than in the models.
Measured on a real tutoring question with the system prompt in `tutor.py` in
place, the four come back at roughly 280-350 tokens (Sonnet), 280-370
(gpt-5.6), 410-710 (Kimi) and 560-1,016 (Gemini, which is much the heaviest).
Eight thousand is several times the worst of those: nothing here is trimmed by
it, and a model that ran away would still be stopped.

WHY IT IS SENT AT ALL, given nobody needs it. Anthropic REQUIRES `max_tokens`
and the other three do not, so the honest choices are one cap everywhere or a
cap on Anthropic alone -- and the second is a vendor-shaped thumb on the scale
of the one comparison this feature exists to support. Sending it to everybody
costs nothing and makes the sentence in the write-up true: all models were
capped identically, and none of them came close.

WHAT ACTUALLY KEEPS ANSWERS SHORT is `briefing.DEFAULT_INSTRUCTIONS` ("Be
brief"), or what the course wrote instead, the same words to every model. That
is a control that applies equally by construction, which a token cap can only
ever approximate.

THIS USED TO BE 1,500, AND USED TO CLIMB WITH THE THINKING LEVEL. Both are
gone. The climb was answering a truncation measured WITHOUT the system prompt;
with it, no level of any model gets near even the old number, so all the ladder
did was make one vendor's cap vary with an experimental condition.
"""

CAP_FIELDS: Mapping[type, str] = {
    AnthropicProvider.ModelMetadata: "max_tokens",
    GoogleProvider.ModelMetadata: "max_output_tokens",
    OpenAIProvider.ModelMetadata: "max_completion_tokens",
    OpenRouterProvider.ModelMetadata: "max_tokens",
}
"""What each provider calls the cap, since no two of them agree.

The point of the table is that `MOST_TOKENS` can be handed to every one of
them without anything above here knowing that Google says `max_output_tokens`
and Anthropic says `max_tokens`.
"""

CACHE_SETTINGS: Mapping[type, Mapping[str, Any]] = {
    AnthropicProvider.ModelMetadata: {"cache_prefix": True},
}
"""What each provider is told about caching the prompt's prefix.

Only Anthropic is told from here: it caches nothing until asked, and a write
costs more than plain input. What it marks is the system prompt, for an hour,
and the end of the conversation before the question and of the question itself
-- see `_mark_cacheable` in its provider -- which is why `build_prompt` in `conversation.py`
keeps everything that changes per question out of the first two.

Gemini and Moonshot read a repeated prefix from their caches on their own,
when they can, and charge nothing to write it. OpenAI did too, until gpt-5.6:
from then on it caches only up to a breakpoint, and its provider places them
(`mark_reusable`).
"""


@dataclass(frozen=True)
class Offer:
    """One model a question may name, and how to ask it to think.

    KEYED BY OUR WORD, VALUED IN THEIRS. `levels` maps a level from `THINKING_LEVELS`
    onto the arguments that mean it to whichever provider serves this model --
    and a level a model cannot do is simply ABSENT, which is the whole of how
    a subset is expressed. Gemini has no `off` row because that API has no way
    to switch thinking off, and neither have Sonnet 5.6 and GPT-6.2 Sol;
    nothing anywhere else needs to know that.

    KIMI HAS NO `off` EITHER, though its API has one: with reasoning off it
    stops using its tools. Asked "can you fix it?" it answered in words --
    "I can't directly modify files" -- and called nothing; at `low` it read
    the files and offered the change. A tutor that cannot act is not a
    cheaper version of one that can, so the level is not offered. See
    `test_kimi_offers_no_level_at_which_it_stops_using_its_tools`.
    """

    levels: Mapping[ThinkingEffort, tuple[ModelMetadata, ...]]
    default: ThinkingEffort = "off"
    """What this model answers at when a question names no level.

    WHAT IT GOT BEFORE LEVELS EXISTED, for every model here, so that a
    workspace with no panel -- a cohort that was never offered the choice --
    keeps asking exactly what it always asked. For all but Claude's that is
    the fastest level they have. For Claude it is `default`: nothing said
    about thinking, which on that API means adaptive thinking at the model's
    own effort, and which is NOT the same request as `off` now that `off`
    says `disabled` out loud. `default` is in no model's `levels`, so it is
    never drawn and cannot be sent; it only ever arrives by being nobody's
    choice.

    A model with no `off` (Gemini, Kimi, GPT-6.2 Sol) says its least level
    here, since a default must be a level it has or `default`.
    """

    @property
    def levels_least_first(self) -> tuple[ThinkingEffort, ...]:
        """Its levels, least first. What the panel draws, and nothing else."""
        return tuple(one for one in THINKING_LEVELS if one in self.levels)

    def find_nearest_level(self, level: ThinkingEffort) -> ThinkingEffort:
        """The closest level this model actually has to the one asked for.

        FOR DEFAULTS, NOT FOR CHOICES. A person picking from the panel can only
        pick a level the panel drew, and the panel draws `levels_least_first` -- so this
        is here for the level that arrives from somewhere nobody was looking:
        a course configured `off` for a cohort later pointed at Gemini, which
        has no `off`. Clamping answers the question; refusing it would break
        every question in that workspace over a setting nobody can see.

        Nearest by position in `THINKING_LEVELS`, so `off` on Gemini becomes `low`
        rather than `high` -- somebody who asked for less gets the least there
        is, not the most.
        """
        if level == "default":
            return self.default
        mine = self.levels_least_first
        if not mine or level in self.levels:
            return level if level in self.levels else (mine[0] if mine else level)
        target_rank = THINKING_LEVELS.index(level)
        return min(mine, key=lambda one: (abs(THINKING_LEVELS.index(one) - target_rank), one))


OFFERS: Mapping[str, Offer] = {
    "claude-sonnet-5": Offer(
        levels={
            "off": (AnthropicProvider.ModelMetadata(thinking=False),),
            "low": (AnthropicProvider.ModelMetadata(effort="low"),),
            "medium": (AnthropicProvider.ModelMetadata(effort="medium"),),
            "high": (AnthropicProvider.ModelMetadata(effort="high"),),
        },
        default="default",
    ),
    "claude-sonnet-5-6": Offer(
        levels={
            "low": (AnthropicProvider.ModelMetadata(effort="low"),),
            "medium": (AnthropicProvider.ModelMetadata(effort="medium"),),
            "high": (AnthropicProvider.ModelMetadata(effort="high"),),
        },
        default="default",
    ),
    "gemini-3.8-flash": Offer(
        levels={
            "low": (GoogleProvider.ModelMetadata(thinking_level="low"),),
            "medium": (GoogleProvider.ModelMetadata(thinking_level="medium"),),
            "high": (GoogleProvider.ModelMetadata(thinking_level="high"),),
        },
        default="low",
    ),
    "gemini-helium": Offer(
        levels={
            "low": (GoogleProvider.ModelMetadata(thinking_level="low"),),
            "medium": (GoogleProvider.ModelMetadata(thinking_level="medium"),),
            "high": (GoogleProvider.ModelMetadata(thinking_level="high"),),
        },
        default="low",
    ),
    "gemini-4-neon": Offer(
        levels={
            "low": (GoogleProvider.ModelMetadata(thinking_level="low"),),
            "medium": (GoogleProvider.ModelMetadata(thinking_level="medium"),),
            "high": (GoogleProvider.ModelMetadata(thinking_level="high"),),
        },
        default="low",
    ),
    "gpt-5.6-terra": Offer(
        levels={
            "off": (OpenAIProvider.ModelMetadata(reasoning_effort="none"),),
            "low": (OpenAIProvider.ModelMetadata(reasoning_effort="low"),),
            "medium": (OpenAIProvider.ModelMetadata(reasoning_effort="medium"),),
            "high": (OpenAIProvider.ModelMetadata(reasoning_effort="high"),),
        },
    ),
    "gpt-6.1-terra": Offer(
        levels={
            "off": (OpenAIProvider.ModelMetadata(reasoning_effort="none"),),
            "low": (OpenAIProvider.ModelMetadata(reasoning_effort="low"),),
            "medium": (OpenAIProvider.ModelMetadata(reasoning_effort="medium"),),
            "high": (OpenAIProvider.ModelMetadata(reasoning_effort="high"),),
        },
    ),
    "gpt-6.2-sol": Offer(
        levels={
            "low": (OpenAIProvider.ModelMetadata(reasoning_effort="low"),),
            "medium": (OpenAIProvider.ModelMetadata(reasoning_effort="medium"),),
            "high": (OpenAIProvider.ModelMetadata(reasoning_effort="high"),),
        },
        default="low",
    ),
    "moonshotai/kimi-k3": Offer(
        levels={
            "low": (OpenRouterProvider.ModelMetadata(reasoning_effort="low"),),
            "medium": (OpenRouterProvider.ModelMetadata(reasoning_effort="medium"),),
            "high": (OpenRouterProvider.ModelMetadata(reasoning_effort="high"),),
        },
        default="low",
    ),
    "moonshotai/kimi-k3.1-pro": Offer(
        levels={
            "low": (OpenRouterProvider.ModelMetadata(reasoning_effort="low"),),
            "medium": (OpenRouterProvider.ModelMetadata(reasoning_effort="medium"),),
            "high": (OpenRouterProvider.ModelMetadata(reasoning_effort="high"),),
        },
        default="low",
    ),
}
"""Every model a question may ask for, and what each level means to it.

THE KEYS ARE THE PROVIDER'S OWN IDS, not friendly names of ours. They are what
a caller sends, what `routes.py` checks against, and what goes in the transcript
-- one spelling for all three, so a row saying `gpt-5.6-terra` names something
that can be looked up rather than something that has to be translated first.

THE FIRST OF EACH PROVIDER'S IS WHAT ANSWERS when only that provider has a key
and nobody chose (`Tutor`), so a newer one goes after it. The newer ones here
are each provider's middle model on 2026-12-25 -- Sonnet 5.6, Gemini 4 Neon,
GPT-6.2 Sol, Kimi K3.1 Pro -- and what replaces one already offered: Helium for
3.8 Flash, GPT-6.1 Terra for 5.6 Terra.

FOUR WORDS, FOUR DIFFERENT APIS UNDERNEATH, and the table is where that stops
being anybody else's problem. None of these providers agrees with another about
what the levels are called or how they are sent:

  * Anthropic takes an `effort` beside an `adaptive` thinking block, and
    `off` has to be said as `thinking.type: disabled` -- left off entirely,
    current models think anyway, at an effort of their own choosing. That
    unsaid case is real too: it is `default`, the model as it behaved before
    any of this, and what a workspace with no panel still gets. Sonnet 5.6
    refuses `disabled`, so it has no `off`; its own effort is `medium`.
  * Gemini takes a `thinking_level`, REFUSES `minimal` on this model, and
    cannot be told not to think -- hence three rows, and `low` as its default.
    3.8 Flash replaced 3.1 Pro here on 2026-10-02 with the same three rows,
    and Helium and Neon take them too.
  * gpt-5.6 refuses `minimal` in turn and spells the floor `none`, as does
    GPT-6.1 Terra. GPT-6.2 Sol always reasons, and its floor is `low`.
  * Kimi is switched off through `enabled` and turned up through `effort`,
    which are two different arguments rather than one.

Every row above was checked against the live API rather than a document. A
value moved from one row to another is a 400 waiting to happen.
"""


class Tutor(ITutor):
    """`ITutor`, over whichever provider recognizes the model.

    ONLY THE PROVIDERS WITH A KEY. A model is offered when the provider that
    serves it has its API key set, and the default is the first offered model
    in `OFFERS`'s order (Anthropic, Google, OpenAI, OpenRouter) unless `model`
    names one -- `TUTOR_MODEL`, in `deployed.py`. With no key at all the tutor
    is not `is_configured`: the app runs, and the panel says so instead of asking.
    """

    def __init__(
        self,
        *,
        model: str | None = None,
        fallback: str | None = FALLBACK,
        providers: Sequence[Provider] | None = None,
        most_tokens: int = MOST_TOKENS,
        offers: Mapping[str, Offer] | None = None,
    ) -> None:
        self._providers = (
            tuple(providers)
            if providers
            else (
                AnthropicProvider(),
                GoogleProvider(),
                OpenAIProvider(),
                OpenRouterProvider(),
            )
        )
        """ALL FOUR, and order is only a search order: each one is asked
        whether it recognizes the model and every one of them answers by
        prefix, so exactly one ever says yes."""
        self._most_tokens = most_tokens
        self._offers = {
            name: offer
            for name, offer in (OFFERS if offers is None else offers).items()
            if self._has_provider(name)
        }
        self._model = model or next(iter(self._offers), MODEL)
        self._fallback = fallback if fallback and self._has_provider(fallback) else None

    def _has_provider(self, model: str) -> bool:
        return any(
            getattr(provider, "serves", lambda _: True)(model)
            for provider in self._providers
        )

    @property
    def is_configured(self) -> bool:
        """Whether any provider can answer the default model."""
        return self._has_provider(self._model)

    @property
    def model(self) -> str:
        """The default model: `model` as given, else the first offered."""
        return self._model

    @property
    def offered_models(self) -> Sequence[str]:
        """Every model a question may name.

        The default is in it whether or not it is in the catalog, because a
        host that configured one model is a host whose clients may say so.
        """
        if not self.is_configured:
            return ()
        return tuple(dict.fromkeys((self._model, *self._offers)))

    def list_thinking_levels(self, model: str | None = None) -> Sequence[ThinkingEffort]:
        """Which levels that model has, least first, or none if it has no say.

        EMPTY IS A REAL ANSWER and not an error: a host that configured some
        model this file has never heard of gets a tutor that still answers, at
        whatever that provider does by default, and a panel that draws no
        slider because there is nothing to slide.
        """
        offer = self._offers.get(model or self._model)
        return () if offer is None else offer.levels_least_first

    def find_default_level(self, model: str | None = None) -> ThinkingEffort | None:
        """What that model answers at when a question names no level."""
        offer = self._offers.get(model or self._model)
        return None if offer is None else offer.default

    def find_nearest_level(self, model: str | None, level: ThinkingEffort) -> ThinkingEffort:
        """The closest level that model has to the one asked for. See `Offer`."""
        offer = self._offers.get(model or self._model)
        return level if offer is None else offer.find_nearest_level(level)

    async def answer(
        self,
        conversation: Sequence[ChatMessage],
        model: str | None = None,
        thinking_level: ThinkingEffort | None = None,
    ) -> AsyncIterator[str | Usage]:
        """See `ITutor.answer`. Without tools; `converse` is the same with them.

        Raises what the provider's stream failed with. What was already
        yielded -- text, and what it had cost by then -- stays said.
        """
        model_name = model or self._model
        offer = self._offers.get(model_name)
        level = thinking_level or (offer.default if offer else "off")
        stream = await Provider.TextStream.Select(
            Provider.TextStream.Request(
                messages=_messages(conversation),
                model=model_name,
                fallback_model=self._fallback,
                model_metadata=self._metadata(offer, level),
            ),
            *self._providers,
        )
        async for event in stream:
            if event.type == "error":
                raise event.payload
            if event.type == "usage":
                yield Usage(**event.payload._asdict())
                continue
            if event.type != "chunk":
                continue  # tool events: none without tools, which `answer` never offers
            yield event.payload.delta

    def messages(self, conversation: Sequence[ChatMessage]) -> list[Msg]:
        """Ours, in the library's shape -- for a caller about to add tool
        calls and results to them. See `_messages`."""
        return _messages(conversation)

    async def converse(
        self,
        messages: list[Msg],
        tools: Sequence[Tool],
        model: str | None = None,
        thinking_level: ThinkingEffort | None = None,
        tool_choice: Literal["auto", "avoid", "none"] = "auto",
        session: str | None = None,
    ) -> AsyncIterator[str | Usage | ToolCall | dict[str, Any]]:
        """`answer`, with tools, over messages already in the library's shape.

        Yields text deltas as they stream, what the request has cost so far
        (each `Usage` in place of the one before), every `ToolCall` the
        model made, and -- once it has finished -- the turn as a dict
        (`Event.Turn`): the assistant's message. To answer the calls and go
        on, append that dict to `messages` as it is, then one
        `{"role": "tool", "tool_call_id": call.id, "content": ...}` per call
        (`"is_error": True` for one that failed), and call this again.

        TO MAKE THE MODEL FINISH IN WORDS, say so in a last user message and
        give `tool_choice="avoid"` with the same tools, which keeps the
        provider's cache; if it calls a tool even so, ask again with
        `"none"`, which it cannot refuse. See `tool_choice` in the library
        for what each costs, and `session` there for what that names.

        THE SAME FOR EVERY MODEL HERE. Each provider sends the tools, reads
        the calls and takes the results back in its own API's shape --
        Anthropic's blocks, OpenAI's `tool_calls`, Gemini's function calls
        with their thought signatures, OpenRouter's reasoning -- and none of
        that reaches this side of the dict. See `Tool` in the library for
        what each of them does.
        """
        model_name = model or self._model
        offer = self._offers.get(model_name)
        level = thinking_level or (offer.default if offer else "off")
        stream = await Provider.TextStream.Select(
            Provider.TextStream.Request(
                messages=messages,
                model=model_name,
                fallback_model=self._fallback,
                model_metadata=self._metadata(offer, level),
                tools=tuple(tools),
                tool_choice=tool_choice,
                session=session,
            ),
            *self._providers,
        )
        async for event in stream:
            if event.type == "error":
                raise event.payload
            if event.type == "usage":
                yield Usage(**event.payload._asdict())
                continue
            if event.type == "tool_call":
                yield event.payload
                continue
            if event.type == "turn":
                yield event.payload
                continue
            if event.type == "chunk":
                yield event.payload.delta

    def _metadata(self, offer: Offer | None, level: ThinkingEffort) -> list[ModelMetadata]:
        """What this level means to whichever provider takes the request.

        ONE ENTRY PER PROVIDER, EVERY TIME, each carrying the same cap -- so
        whichever of them recognizes the model finds a cap waiting, and finds
        the same one its neighbors were given. That is what makes the cap a
        property of the deployment rather than of the vendor; see
        `MOST_TOKENS`.

        EVERY PROVIDER RATHER THAN JUST THE ONE SERVING THIS MODEL, because
        `FALLBACK` is an Anthropic model: a Gemini question that fails over
        would otherwise arrive somewhere that requires a cap holding nothing
        but the library's own default.

        MERGED, NOT APPENDED. A request carries at most one metadata of each
        type and the FIRST is the one read, so a separate entry holding the cap
        would be looked straight past -- taking the thinking level with it, or
        being taken past by it. Each level's settings and the cap have to end
        up in the same object, which is what `replace` is doing here.
        """
        level_settings = {
            type(one): one
            for one in (tuple(offer.levels.get(level, ())) if offer else ())
        }
        return [
            replace(
                level_settings.get(kind) or kind(),
                **{cap_field: self._most_tokens},
                **CACHE_SETTINGS.get(kind, {}),
            )
            for kind, cap_field in CAP_FIELDS.items()
        ]


def _messages(conversation: Sequence[ChatMessage]) -> list[Msg]:
    """Ours, in the shape the library takes.

    The library's `Msg` is OpenAI's message param whichever provider ends up
    serving it -- the Anthropic one lifts the system message out itself -- so
    a system line goes in as a message rather than as a separate argument.

    Images go as data URLs, which every provider in the library reads back
    into its own image block. Each is introduced by name, so the text can
    refer to "Image 2" and the model knows which one that is.
    """
    return [_message(one) for one in conversation]


def _message(one: ChatMessage) -> Msg:
    """One line. An earlier answer's calls go as `tool_calls` and their
    results as `tool` messages, the shape a provider's own turn takes in the
    tool loop -- so each provider rebuilds them as it rebuilds a turn another
    provider made (see `Tool` in `llms/providers/base.py`)."""
    if one.role == "tool":
        return cast(
            Msg,
            {
                "role": "tool",
                "tool_call_id": one.call_id,
                "content": one.text,
                **({"is_error": True} if one.is_error else {}),
            },
        )
    message: dict[str, Any] = {"role": one.role, "content": _content(one)}
    if one.calls:
        message["tool_calls"] = [
            openai_tool_call(ToolCall(id=call.id, name=call.name, input=call.input))
            for call in one.calls
        ]
    return cast(Msg, message)


def _content(one: ChatMessage) -> str | list[dict[str, Any]]:
    if not one.images:
        return one.text
    parts: list[dict[str, Any]] = []
    for number, image in enumerate(one.images, start=1):
        base64_text = base64.b64encode(image.data).decode()
        parts.append({"type": "text", "text": f"Image {number}: {image.name}"})
        parts.append(
            {"type": "image_url", "image_url": {"url": f"data:{image.mime};base64,{base64_text}"}}
        )
    parts.append({"type": "text", "text": one.text})
    return parts
