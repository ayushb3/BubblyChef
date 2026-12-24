"""The operation ledger (#966): which confirms the server has already done.

A confirm whose reply is lost gets sent again, and must not apply twice. Each one
carries a reference the client made once; the first request to insert the matching
row in `ingestion_logs` owns the work, and every later one finds that row.

How the table's columns are used here:
- `id`: derived from the user, the kind of operation and the client's reference, so
  the primary key is the claim, and nobody can reach another user's entry with a
  known or guessed reference;
- `request_id`: which worker holds the entry. Only its holder can write the journal;
- `proposal`: the journal (status, and whatever is needed to finish or replay).
"""

import json
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid5

_NAMESPACE = UUID("5c1f6a0e-9d0b-4c1c-9a53-0f9a6d3f9660")


@dataclass(frozen=True)
class Operation:
    """A ledger entry as read."""

    lease: str
    journal: dict[str, Any]


def operation_id(user_id: str, kind: str, *key: str) -> str:
    """The ledger id for one operation of one user."""
    return str(uuid5(_NAMESPACE, json.dumps([user_id, kind, *key])))
