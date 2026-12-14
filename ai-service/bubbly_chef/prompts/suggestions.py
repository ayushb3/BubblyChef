"""LLM prompt for the one generated pick on the home answer card.

Feeds `bubbly_chef.services.suggestions_service._generate_idea`. The model only
proposes a dish idea; it never ranks or chooses the saved picks (that is
deterministic, in `services/suggestions_ranking.py`). Edits here change model
behaviour even when the tests stay green.
"""

IDEA_PROMPT = """\
Suggest ONE {meal} dish a home cook could make right now, mostly from their pantry.

Pantry, most urgent first (items marked "expiring" should be used soon, but only \
where they suit the dish):
{pantry}

Rules:{must_use}
- Use mostly the pantry items above; at most two common extras (salt, oil and \
water don't count).
- It must be a {meal} dish.
- Do not suggest any of these, which the user already sees: {avoid}.
- title: the dish name, at most 6 words.
- why: at most 6 words on why it fits, naming a pantry item (e.g. "uses your spinach").
- ingredients: the main ingredient names only, no quantities.
- total_time_minutes: a realistic estimate.{allergies}{dislikes}
"""

# Added to the rules when the user tapped "Use this" on one food (#930).
MUST_USE_RULE = """
- The dish MUST be built around the user's {item}: name it in the ingredients and in the why."""

MEAL_WORDS: dict[str, str] = {
    "breakfast": "breakfast",
    "lunch": "lunch",
    "dinner": "dinner",
    "late_snack": "late-night snack",
}
