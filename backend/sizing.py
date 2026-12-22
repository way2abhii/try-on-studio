"""Size recommendation: plain arithmetic, so it is predictable and testable.

Ease = garment chest minus body chest. A shirt needs some spare room to be
comfortable, and how much depends on the fit the shopper likes.
"""

TARGET_EASE_CM = {"slim": 6, "regular": 10, "loose": 16}
MIN_EASE_CM = 4        # below this a non-stretch shirt is too tight
MAX_EXTRA_EASE_CM = 10  # above target by more than this is too big


def recommend_size(product: dict, chest_cm: float, fit: str = "regular",
                   shoulder_cm: float | None = None) -> dict:
    if not 60 <= chest_cm <= 170:
        raise ValueError("Chest must be between 60 and 170 cm (measure around the body).")
    if shoulder_cm is not None and not 30 <= shoulder_cm <= 65:
        raise ValueError("Shoulder width must be between 30 and 65 cm.")
    if not all("chest_cm" in g for g in product["sizes"].values()):
        raise ValueError("There is no size chart for this item.")
    if fit not in TARGET_EASE_CM:
        raise ValueError("Fit must be slim, regular or loose.")

    target = TARGET_EASE_CM[fit]
    options = []
    for size, garment in product["sizes"].items():
        ease = garment["chest_cm"] - chest_cm
        score = abs(ease - target)
        notes = []
        if shoulder_cm is not None:
            gap = garment["shoulder_cm"] - shoulder_cm
            if gap < -1:
                notes.append("tight across the shoulders")
                score += abs(gap) * 3
        options.append({"size": size, "ease_cm": round(ease, 1), "score": score, "notes": notes})

    wearable = [o for o in options
                if MIN_EASE_CM <= o["ease_cm"] <= target + MAX_EXTRA_EASE_CM]
    if not wearable:
        return {"size": None, "fit": fit,
                "message": "No size in this product is likely to fit you well."}

    best = min(wearable, key=lambda o: o["score"])
    message = f"Size {best['size']}: about {best['ease_cm']:g} cm of room at the chest."
    if best["notes"]:
        message += " Note: " + ", ".join(best["notes"]) + "."
    return {"size": best["size"], "fit": fit, "ease_cm": best["ease_cm"], "message": message}
