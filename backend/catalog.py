"""Product data. Swap the JSON file for your store's database later."""
import json
from pathlib import Path

_DATA = Path(__file__).parent / "data" / "products.json"


def list_products() -> list[dict]:
    return json.loads(_DATA.read_text(encoding="utf-8"))


def get_product(product_id: str) -> dict | None:
    return next((p for p in list_products() if p["id"] == product_id), None)
