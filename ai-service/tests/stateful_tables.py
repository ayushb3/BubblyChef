"""An in-memory stand-in for the Supabase client that keeps state (#966).

Behaves like the real tables where exactly-once writes depend on it: a primary key
that refuses a second insert, conditional updates that match no row, NUMERIC
rounding, and the `updated_at` trigger. `on_write` runs around every write, so a
test can stop the process, fail a call, or let another request in at any point.
"""

from __future__ import annotations

import copy
import uuid
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

from postgrest.exceptions import APIError

Row = dict[str, Any]

_PLACES = {"pantry_items": {"quantity": 2, "quantity_base": 4}}
_HAS_UPDATED_AT = {"pantry_items", "recipes", "meals"}


class Killed(BaseException):
    """The process died here: no `except Exception` gets to tidy up."""


class _Result:
    def __init__(self, data: list[Row]) -> None:
        self.data = data
        self.count = len(data)


class StatefulTables:
    def __init__(self, **tables: list[Row]) -> None:
        self.tables: dict[str, list[Row]] = {name: [] for name in ("ingestion_logs",)}
        self._clock = datetime(2026, 12, 1, tzinfo=UTC)
        self.on_write: Callable[[str, str, str], None] | None = None
        for name, rows in tables.items():
            self.tables[name] = [{"updated_at": self.tick(), **row} for row in rows]

    def tick(self) -> str:
        self._clock += timedelta(microseconds=1)
        return self._clock.isoformat()

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def row(self, table: str, row_id: str) -> Row:
        return next(r for r in self.tables[table] if r["id"] == row_id)

    def pass_time(self, seconds: int) -> None:
        """As if `seconds` went by: every stored lease and cook time is that much older."""

        def older(value: Any) -> Any:
            if not isinstance(value, str):
                return value
            return (datetime.fromisoformat(value) - timedelta(seconds=seconds)).isoformat()

        for entry in self.tables["ingestion_logs"]:
            for key in ("leased_at", "last_cooked_at"):
                if entry["proposal"].get(key):
                    entry["proposal"][key] = older(entry["proposal"][key])
        for meal in self.tables.get("meals", []):
            meal["last_cooked_at"] = older(meal.get("last_cooked_at"))


class _Query:
    def __init__(self, db: StatefulTables, table: str) -> None:
        self._db = db
        self._table = table
        self._op = "select"
        self._payload: Any = None
        self._tests: list[Callable[[Row], bool]] = []
        self._limit: int | None = None
        self._ignore_duplicates = False

    def select(self, *_a: Any, **_k: Any) -> _Query:
        return self

    def _write(self, op: str, payload: Any) -> _Query:
        self._op, self._payload = op, payload
        return self

    def insert(self, payload: Any) -> _Query:
        return self._write("insert", payload)

    def update(self, payload: Row) -> _Query:
        return self._write("update", payload)

    def upsert(self, payload: Any, *, on_conflict: str, ignore_duplicates: bool = False) -> _Query:
        assert on_conflict == "id"
        self._ignore_duplicates = ignore_duplicates
        return self._write("upsert", payload)

    def delete(self) -> _Query:
        return self._write("delete", None)

    def eq(self, column: str, value: Any) -> _Query:
        # SQL: nothing equals NULL.
        self._tests.append(lambda r: r.get(column) is not None and r[column] == value)
        return self

    def is_(self, column: str, value: None) -> _Query:
        self._tests.append(lambda r: r.get(column) is value)
        return self

    def or_(self, expression: str) -> _Query:
        parts = [p.split(".", 2) for p in expression.split(",")]

        def matches(row: Row) -> bool:
            return any(
                row.get(col) is None if op == "is" else row.get(col) not in (None, value)
                for col, op, value in parts
            )

        self._tests.append(matches)
        return self

    def order(self, *_a: Any, **_k: Any) -> _Query:
        return self

    def limit(self, n: int) -> _Query:
        self._limit = n
        return self

    def execute(self) -> _Result:
        if self._op == "select":
            return _Result(copy.deepcopy(self._matching()[: self._limit]))
        if self._db.on_write:
            self._db.on_write(self._table, self._op, "before")
        data = copy.deepcopy(getattr(self, f"_do_{self._op}")())
        if self._db.on_write:
            self._db.on_write(self._table, self._op, "after")
        return _Result(data)

    def _rows(self) -> list[Row]:
        return self._db.tables.setdefault(self._table, [])

    def _matching(self) -> list[Row]:
        return [r for r in self._rows() if all(test(r) for test in self._tests)]

    def _store(self, row: Row, payload: Row) -> Row:
        for column, value in copy.deepcopy(payload).items():
            places = _PLACES.get(self._table, {}).get(column)
            row[column] = round(value, places) if places and value is not None else value
        if self._table in _HAS_UPDATED_AT:
            row["updated_at"] = self._db.tick()
        return row

    def _put(self, *, on_conflict: str) -> list[Row]:
        payloads = self._payload if isinstance(self._payload, list) else [self._payload]
        by_id = {r["id"]: r for r in self._rows()}
        clash = [p for p in payloads if p.get("id") in by_id]
        if clash and on_conflict == "raise":
            raise APIError({"code": "23505", "message": "duplicate key value"})
        out: list[Row] = []
        for payload in payloads:
            existing = by_id.get(payload.get("id"))
            if existing is None:
                row = self._store({"id": str(uuid.uuid4())}, payload)
                self._rows().append(row)
                by_id[row["id"]] = row
                out.append(row)
            elif on_conflict == "update":
                out.append(self._store(existing, payload))
        return out

    def _do_insert(self) -> list[Row]:
        return self._put(on_conflict="raise")

    def _do_upsert(self) -> list[Row]:
        return self._put(on_conflict="ignore" if self._ignore_duplicates else "update")

    def _do_update(self) -> list[Row]:
        return [self._store(r, self._payload) for r in self._matching()]

    def _do_delete(self) -> list[Row]:
        gone = self._matching()
        self._db.tables[self._table] = [r for r in self._rows() if r not in gone]
        return gone
