"""How hard the user wants expiring food pushed into suggestions (issue #502, Spec B.10).

The profile's `expiry_priority` setting, three levels:

* `off`        -- expiring food gets no special treatment: no urgency points when
                  ranking the pantry, no "expiring soon" block or rule in a prompt.
* `gentle`     -- the default, and what every user had before the setting existed: a
                  nudge the model may decline when an expiring item doesn't belong.
* `aggressive` -- build around expiring food wherever it can work.

Whatever the level, an explicit dish request (a named dish, a cuisine, "must use"
ingredients) wins: expiring items are added only where they fit.

Pure: no I/O. `services.expiry_priority` reads the stored value.
"""

from typing import Literal, get_args

ExpiryPriority = Literal["off", "gentle", "aggressive"]

EXPIRY_PRIORITIES: tuple[str, ...] = get_args(ExpiryPriority)
DEFAULT_EXPIRY_PRIORITY: ExpiryPriority = "gentle"

# `score_and_rank` urgency points as (urgent band, soon band); see `expiry_band`.
_URGENCY_WEIGHTS: dict[ExpiryPriority, tuple[int, int]] = {
    "off": (0, 0),
    "gentle": (4, 2),
    "aggressive": (8, 5),
}


def coerce_expiry_priority(raw: object) -> ExpiryPriority:
    """`raw` as a level, or the default (Gentle) when it is missing or not a known level.

    A profile row from before the column existed, a NULL, or a stray string must all
    behave as Gentle rather than raise.
    """
    if isinstance(raw, str):
        key = raw.strip().lower()
        if key == "off":
            return "off"
        if key == "gentle":
            return "gentle"
        if key == "aggressive":
            return "aggressive"
    return DEFAULT_EXPIRY_PRIORITY


def urgency_weights(priority: ExpiryPriority) -> tuple[int, int]:
    """Points an item earns in the urgent band, and in the soon band (`expiry_band`)."""
    return _URGENCY_WEIGHTS[priority]


# The one expiry rule (Kitchen Answers PRD, "Ranking"). Every "is this expiring?"
# check in the service goes through these, instead of each module keeping its own
# 3 and 7: ranking, prompts, `PantryItem.is_expiring_soon` and the dashboard.
EXPIRY_URGENT_DAYS = 3
"""Expires within this many days (today included): urgent, "use it first"."""
EXPIRY_SOON_DAYS = 7
"""Expires within this many days: soon, a smaller nudge."""

ExpiryBand = Literal["expired", "urgent", "soon"]


def expiry_band(
    days_left: int | None,
    *,
    urgent_days: int = EXPIRY_URGENT_DAYS,
    soon_days: int = EXPIRY_SOON_DAYS,
) -> ExpiryBand | None:
    """Which expiry band `days_left` (days until the expiry date) falls in.

    `None` when there is no date or it is further off than `soon_days`. Past the
    date is `expired`, never `urgent`: food that expired weeks ago must not be pushed
    as "use this first" (#239). `urgent_days`/`soon_days` exist only for the
    dashboard's `Settings` overrides; everything else uses the defaults.
    """
    if days_left is None:
        return None
    if days_left < 0:
        return "expired"
    if days_left <= urgent_days:
        return "urgent"
    if days_left <= soon_days:
        return "soon"
    return None


def is_expiring_urgently(days_left: int | None) -> bool:
    """Not yet expired, and expires within `EXPIRY_URGENT_DAYS`."""
    return expiry_band(days_left) == "urgent"


def is_expiring_within_soon_window(days_left: int | None) -> bool:
    """Not yet expired, and expires within `EXPIRY_SOON_DAYS`."""
    return expiry_band(days_left) in ("urgent", "soon")
