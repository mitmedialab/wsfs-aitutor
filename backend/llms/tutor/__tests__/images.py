"""Pictures handed to the tutor: which go as they are, which are shrunk to
what a provider takes (`fit_image`), and where they go in the message the model
is given (`_messages`).
"""

import base64
import io
from typing import Any

from PIL import Image as Pillow

from llms.tutor.llm import _messages
from llms.tutor.images import MOST_IMAGE_BYTES, fit_image
from llms.tutor.tutor import Image, ChatMessage


def png(width: int, height: int) -> bytes:
    out = io.BytesIO()
    Pillow.effect_noise((width, height), 64).convert("RGB").save(out, format="PNG")
    return out.getvalue()


def test_small_image_goes_as_it_is() -> None:
    data = png(64, 64)
    image = fit_image("plot.png", data)
    assert image == Image(name="plot.png", mime="image/png", data=data)


def test_small_image_is_said_to_be_what_it_is() -> None:
    for format, mime in [("JPEG", "image/jpeg"), ("WEBP", "image/webp"), ("GIF", "image/gif"), ("PNG", "image/png")]:
        data = flat(format, 64, 64)
        assert fit_image("picture.png", data) == Image(name="picture.png", mime=mime, data=data)


def test_non_image_is_not_an_image() -> None:
    assert fit_image("notes.pdf", b"%PDF") is None
    assert fit_image("photo.png", b"not really a png") is None


def test_wide_but_small_image_is_shrunk_too() -> None:
    out = io.BytesIO()
    Pillow.new("RGB", (6000, 200), "white").save(out, format="PNG")
    data = out.getvalue()
    assert len(data) < MOST_IMAGE_BYTES
    image = fit_image("banner.png", data)
    assert image is not None and image.mime == "image/jpeg"
    with Pillow.open(io.BytesIO(image.data)) as shrunk:
        assert shrunk.size[0] <= 1568


def test_transparent_background_becomes_white() -> None:
    out = io.BytesIO()
    Pillow.new("RGBA", (2000, 2000), (0, 0, 0, 0)).save(out, format="PNG")
    image = fit_image("plot.png", out.getvalue())
    assert image is not None
    with Pillow.open(io.BytesIO(image.data)) as flat:
        assert flat.getpixel((10, 10)) == (255, 255, 255)


def test_big_image_is_shrunk() -> None:
    data = png(3000, 2200)
    assert len(data) > MOST_IMAGE_BYTES
    image = fit_image("photo.png", data)
    assert image is not None
    assert image.mime == "image/jpeg"
    assert len(image.data) <= MOST_IMAGE_BYTES
    with Pillow.open(io.BytesIO(image.data)) as shrunk:
        assert max(shrunk.size) <= 1568


def test_unreadable_big_image_is_dropped() -> None:
    assert fit_image("photo.png", b"x" * (MOST_IMAGE_BYTES + 1)) is None


def flat(format: str, width: int, height: int) -> bytes:
    """A picture of one color: enormous in pixels, small as a file."""
    out = io.BytesIO()
    Pillow.new("L", (width, height), 200).save(out, format=format)
    return out.getvalue()


def test_small_file_of_too_many_pixels_is_not_decoded() -> None:
    data = flat("PNG", 8000, 8000)
    assert len(data) < MOST_IMAGE_BYTES
    assert fit_image("bomb.png", data) is None


def test_photo_of_as_many_pixels_is_shrunk_as_it_is_decoded() -> None:
    image = fit_image("photo.jpg", flat("JPEG", 8000, 8000))
    assert image is not None
    with Pillow.open(io.BytesIO(image.data)) as shrunk:
        assert max(shrunk.size) <= 1568


def test_format_not_offered_is_not_opened_whatever_it_is_called() -> None:
    assert fit_image("photo.png", flat("TIFF", 64, 64)) is None


def test_text_only_message_stays_a_string() -> None:
    assert _messages([ChatMessage(role="user", text="hi")]) == [{"role": "user", "content": "hi"}]


def test_images_become_parts_before_the_text() -> None:
    picture = Image(name="plot.png", mime="image/png", data=b"\x89PNG")
    [message] = _messages([ChatMessage(role="user", text="what is this?", images=(picture,))])
    assert message["role"] == "user"
    content = message["content"]
    assert isinstance(content, list)
    parts: list[dict[str, Any]] = [dict(part) for part in content]
    assert [part["type"] for part in parts] == ["text", "image_url", "text"]
    assert parts[0]["text"] == "Image 1: plot.png"
    base64_text = base64.b64encode(b"\x89PNG").decode()
    assert parts[1]["image_url"]["url"] == f"data:image/png;base64,{base64_text}"
    assert parts[2]["text"] == "what is this?"
