import io

import pytest
from PIL import Image

from backend.tryon import images
from backend.tryon.images import ImageProblem


def photo(size=(600, 800), fmt="JPEG", mode="RGB", color=(120, 90, 60), **save):
    out = io.BytesIO()
    Image.new(mode, size, color).save(out, format=fmt, **save)
    return out.getvalue()


def test_accepts_jpeg_png_and_webp():
    for fmt in ("JPEG", "PNG", "WEBP"):
        assert images.load_photo(photo(fmt=fmt), "photo").size == (600, 800)


def test_rejects_files_that_are_not_photos():
    with pytest.raises(ImageProblem, match="not a JPEG, PNG or WebP"):
        images.load_photo(b"hello, I am a text file", "photo")
    with pytest.raises(ImageProblem, match="not a JPEG, PNG or WebP"):
        images.load_photo(photo(fmt="GIF", mode="P", color=1), "photo")
    with pytest.raises(ImageProblem, match="empty"):
        images.load_photo(b"", "photo")


def test_rejects_tiny_narrow_and_oversized_photos():
    with pytest.raises(ImageProblem, match="too small"):
        images.load_photo(photo(size=(200, 300)), "photo")
    with pytest.raises(ImageProblem, match="narrow"):
        images.load_photo(photo(size=(300, 1500)), "photo")
    with pytest.raises(ImageProblem, match="larger than") as problem:
        images.load_photo(photo(), "photo", max_bytes=1000)
    assert problem.value.status == 413


def test_rejects_damaged_files():
    data = photo(size=(800, 800), fmt="PNG")
    with pytest.raises(ImageProblem, match="damaged"):
        images.load_photo(data[: len(data) // 2], "photo")


def test_turns_phone_photos_upright_and_drops_hidden_data():
    exif = Image.Exif()
    exif[0x0112] = 6                      # "turn 90 degrees to show"
    exif[0x010F] = "Phone maker"          # an example of hidden data
    data = photo(size=(800, 600), exif=exif.tobytes())
    person = images.prepare_person(images.load_photo(data, "photo"))
    assert person.size == (600, 800)      # now portrait, the right way up
    saved = Image.open(io.BytesIO(images.to_png(person)))
    assert len(saved.getexif()) == 0


def test_shrinks_very_large_photos():
    person = images.prepare_person(images.load_photo(photo(size=(3000, 4000)), "photo"))
    assert max(person.size) == images.LONG_SIDE


def test_garment_with_see_through_background_is_trimmed_onto_white():
    garment = Image.new("RGBA", (1000, 1000), (0, 0, 0, 0))
    garment.paste((40, 60, 160, 255), (300, 200, 700, 800))   # a 400 x 600 "shirt"
    out = io.BytesIO()
    garment.save(out, format="PNG")
    ready = images.prepare_garment(images.load_photo(out.getvalue(), "garment photo"))
    assert ready.mode == "RGB"
    assert ready.getpixel((2, 2)) == (255, 255, 255)
    assert ready.getpixel((ready.width // 2, ready.height // 2)) == (40, 60, 160)
    assert ready.size == (400 + 2 * 36, 600 + 2 * 36)          # trimmed, 6% margin


def test_fully_see_through_garment_is_refused():
    with pytest.raises(ImageProblem, match="see-through"):
        images.prepare_garment(images.load_photo(
            photo(fmt="PNG", mode="RGBA", color=(0, 0, 0, 0)), "garment photo"))
