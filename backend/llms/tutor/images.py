"""The pictures a model is shown, made small enough for every provider."""

from __future__ import annotations

import io

from .tutor import Image


IMAGE_MIMES = ("image/jpeg", "image/png", "image/gif", "image/webp")
"""What every provider in `llm.py` accepts as an image."""

MOST_IMAGE_BYTES = 4 * 1024 * 1024
"""The largest image sent as it stands; a bigger one is shrunk first. Under
the 5 MB the strictest provider refuses, with room for base64."""

LONGEST_EDGE = 1568
"""Pixels. Providers downscale to about this anyway, so a picture shrunk to
it loses nothing the model would have seen, costs fewer tokens, and can never
hit the edge limit a provider refuses outright."""

MOST_PIXELS = 40_000_000
"""The most pixels decoded to shrink a picture, at up to 8 bytes each while it
is done. A file of half a megabyte can hold 170 million of one color, which
took the backend over a gigabyte to open. A larger picture is not shown."""


def fit_image(name: str, data: bytes) -> Image | None:
    """`data` as an image a provider will take, or nothing if it cannot be made one.

    What it is comes from the bytes, not from a name or a claim: a provider
    refuses a picture that is not what it is said to be. Decodes and
    re-encodes, so call it off the event loop.
    """
    try:
        from PIL import Image as Pillow

        # Only these formats: Pillow knows dozens more, and a student chooses the bytes.
        with Pillow.open(io.BytesIO(data), formats=("JPEG", "PNG", "GIF", "WEBP")) as source:
            mime = Pillow.MIME.get(source.format or "")
            if mime in IMAGE_MIMES and len(data) <= MOST_IMAGE_BYTES and max(source.size) <= LONGEST_EDGE:
                return Image(name=name, mime=mime, data=data)
            # A JPEG can be decoded at a fraction of its size, so a photo from
            # any phone fits; for the other formats this does nothing.
            source.draft("RGB", (LONGEST_EDGE, LONGEST_EDGE))
            if source.width * source.height > MOST_PIXELS:
                return None
            picture = source.convert("RGBA")
        picture.thumbnail((LONGEST_EDGE, LONGEST_EDGE))
        flat = Pillow.new("RGB", picture.size, "white")
        flat.paste(picture, mask=picture.getchannel("A"))
        for quality in (85, 70, 50):
            out = io.BytesIO()
            flat.save(out, format="JPEG", quality=quality, optimize=True)
            if out.tell() <= MOST_IMAGE_BYTES:
                return Image(name=name, mime="image/jpeg", data=out.getvalue())
    except Exception:  # noqa: BLE001 -- a picture that cannot be read is just not shown
        return None
    return None
