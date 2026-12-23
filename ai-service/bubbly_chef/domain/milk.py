"""Which names are a milk that belongs in the fridge (#956).

Mirrors ``nextjs/src/lib/milk.ts``; change the two together.
"""

import re

# Names that say the food is a tin or a dry good, not a fridge milk.
_NOT_FRIDGE = re.compile(r"\b(canned|tinned|cans?|condensed|evaporated|powder(ed)?|dry|dried)\b")
_PLANT = re.compile(
    r"\b(soy|soya|almond|oat|rice|cashew|hemp|pea(?=[\s-]?milk)|hazelnut|macadamia|flax)"
    r"(\b|(?=milk))"
)
# Words that may follow "milk" without changing what the food is.
_TRAILING = re.compile(
    r"(\s+(original|unsweetened|sweetened|vanilla|organic|plain"
    r"|\d[\d./]*\s*(%|fl\.? ?oz|oz|ml|l|gal|gallon|qt|pint|pt|ct|pk)?))+$"
)
# Coconut milk is usually a tin; only these words mark the carton kind.
_COCONUT_CARTON = re.compile(r"\b(unsweetened|sweetened|vanilla|original)\b")


def milk_kind(name: str) -> str | None:
    """Return "plant" or "dairy" when *name* is a fridge milk, else None."""
    lower = name.lower()
    if _NOT_FRIDGE.search(lower):
        return None
    head = _TRAILING.sub("", lower.split(",")[0].strip())
    if not re.search(r"(\bmilk|\b(soy|soya|oat|almond)milk)$", head):
        return None
    if _PLANT.search(lower):
        return "plant"
    if re.search(r"\bcoconut\b", lower):
        return "plant" if _COCONUT_CARTON.search(lower) else None
    return "dairy"


def milk_category(name: str, category: str) -> str:
    """Correct a category that would mislabel a milk or shelve it.

    Plant milks are drinks, never dairy. Other categories are left as given.
    """
    kind = milk_kind(name)
    if kind == "plant" and category in ("dry_goods", "dairy", "other"):
        return "beverages"
    if kind == "dairy" and category in ("dry_goods", "other"):
        return "dairy"
    return category
