"""Checks and prepares the two photos for AI try-on.

Every upload passes through here before it is stored or sent anywhere.
"""
import io

from PIL import Image, ImageOps, UnidentifiedImageError

ALLOWED_FORMATS = ("JPEG", "PNG", "WEBP")
MAX_BYTES = 10 * 1024 * 1024   # 10 MB per photo
MIN_SIDE = 256                 # models work at about 768 x 1024; smaller is too blurry
MAX_PIXELS = 40_000_000        # refuses tiny files that unpack into huge images
MAX_ASPECT = 4                 # a 1 x 5 strip is not a usable photo
LONG_SIDE = 2048               # bigger photos are shrunk; the models use less anyway


class ImageProblem(ValueError):
    """A photo we cannot use. `status` is the HTTP code to answer with."""

    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.status = status


def load_photo(data: bytes, what: str, max_bytes: int = MAX_BYTES) -> Image.Image:
    """Open an uploaded photo, or raise ImageProblem saying what is wrong.
    `what` names the photo in messages, e.g. "garment photo"."""
    if not data:
        raise ImageProblem(f"The {what} is empty.")
    if len(data) > max_bytes:
        raise ImageProblem(f"The {what} is larger than {max_bytes // (1024 * 1024)} MB.", 413)
    try:
        image = Image.open(io.BytesIO(data))
    except (UnidentifiedImageError, OSError):
        raise ImageProblem(f"The {what} is not a JPEG, PNG or WebP image.") from None
    # Look at what the file really is, not at its name.
    if image.format not in ALLOWED_FORMATS:
        raise ImageProblem(f"The {what} is not a JPEG, PNG or WebP image.")
    # The size is read from the header, before the pixels are unpacked.
    if image.width * image.height > MAX_PIXELS:
        raise ImageProblem(f"The {what} has too many pixels. Please use a smaller photo.")
    try:
        image.load()
    except (OSError, SyntaxError, ValueError):
        raise ImageProblem(f"The {what} could not be read. The file may be damaged.") from None
    # Phones save photos sideways plus a note saying how to turn them.
    image = ImageOps.exif_transpose(image)
    width, height = image.size
    if min(width, height) < MIN_SIDE:
        raise ImageProblem(f"The {what} is too small ({width} x {height}). "
                           f"Use one at least {MIN_SIDE} pixels on its short side.")
    if max(width, height) > MAX_ASPECT * min(width, height):
        raise ImageProblem(f"The {what} is too long and narrow to use.")
    return image


def _shrink(image: Image.Image) -> Image.Image:
    if max(image.size) > LONG_SIDE:
        image = image.copy()
        image.thumbnail((LONG_SIDE, LONG_SIDE), Image.LANCZOS)
    return image


def _on_white(image: Image.Image) -> Image.Image:
    """Put a picture with see-through parts on a white background."""
    rgba = image.convert("RGBA")
    white = Image.new("RGB", rgba.size, "white")
    white.paste(rgba, mask=rgba.getchannel("A"))
    return white


def _has_transparency(image: Image.Image) -> bool:
    return image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info


def prepare_person(image: Image.Image) -> Image.Image:
    image = _on_white(image) if _has_transparency(image) else image.convert("RGB")
    return _clean(_shrink(image))


def prepare_garment(image: Image.Image) -> Image.Image:
    """A product photo with a see-through background is trimmed to the garment,
    given a small margin and put on white, as the models expect."""
    if _has_transparency(image):
        rgba = image.convert("RGBA")
        box = rgba.getchannel("A").point(lambda a: 255 if a > 8 else 0).getbbox()
        if box is None:
            raise ImageProblem("The garment photo is completely see-through.")
        rgba = rgba.crop(box)
        margin = round(max(rgba.size) * 0.06)
        framed = Image.new("RGBA", (rgba.width + 2 * margin, rgba.height + 2 * margin), (0, 0, 0, 0))
        framed.paste(rgba, (margin, margin))
        image = _on_white(framed)
    else:
        image = image.convert("RGB")
    return _clean(_shrink(image))


def _clean(image: Image.Image) -> Image.Image:
    """Copy only the pixels, so hidden data such as GPS location is dropped."""
    return Image.frombytes(image.mode, image.size, image.tobytes())


def to_png(image: Image.Image) -> bytes:
    out = io.BytesIO()
    _clean(image).save(out, format="PNG")
    return out.getvalue()
