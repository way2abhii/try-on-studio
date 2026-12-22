"""Which catalog items the AI can try on, and where their product photos are."""
import httpx

from .images import MAX_BYTES

# Catalog category -> the garment kinds the try-on models know.
AI_CATEGORIES = {"shirts": "tops", "jackets": "tops", "t-shirts": "tops",
                 "dresses": "one-pieces"}


class GarmentProblem(Exception):
    pass


def ai_category(product: dict) -> str | None:
    return AI_CATEGORIES.get(product.get("category", ""))


class CatalogPhotos:
    """Downloads product photos. Only addresses from our own catalog are fetched,
    never one sent by the browser, so nobody can make the server fetch other pages."""

    def __init__(self, http: httpx.Client | None = None):
        self.http = http or httpx.Client(timeout=15, follow_redirects=True)
        self.cache: dict[str, bytes] = {}

    def get(self, product: dict) -> bytes | None:
        url = product.get("image")
        if not url:
            return None
        if url in self.cache:
            return self.cache[url]
        # DummyJSON listings point at a 300 px thumbnail; 1.webp is the 1000 px photo.
        candidates = [url.replace("/thumbnail.webp", "/1.webp"), url]
        for candidate in dict.fromkeys(candidates):
            try:
                response = self.http.get(candidate)
            except httpx.HTTPError:
                continue
            if response.is_success and 0 < len(response.content) <= MAX_BYTES:
                self.cache[url] = response.content
                return response.content
        raise GarmentProblem("Could not download this product's photo right now. "
                             "Upload a garment photo instead.")
