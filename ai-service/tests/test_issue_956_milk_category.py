"""Issue #956: plant milks are drinks kept in the fridge, not shelf dry goods."""

from unittest.mock import patch

import pytest

from bubbly_chef.domain.normalizer import resolve_category
from bubbly_chef.services import receipt_parser
from bubbly_chef.workflows import product_ingest, receipt_ingest
from bubbly_chef.workflows.pantry import nodes


@pytest.mark.parametrize(
    "name",
    [
        "soy milk",
        "Unsweetened Soy Milk",
        "soymilk",
        "Silk Soy Milk, Vanilla",
        "almond milk",
        "Oat Milk 64 oz",
        "rice milk",
        "cashew milk",
        "unsweetened coconut milk",
    ],
)
def test_plant_milk_resolves_to_beverages(name: str) -> None:
    assert resolve_category(name) == "beverages"


@pytest.mark.parametrize(
    "name",
    [
        "milk",
        "whole milk",
        "coconut milk",
        "canned coconut milk",
        "milk chocolate",
        "almond milk chocolate",
        "oat milk powder",
        "dry milk",
        "sweetened condensed milk",
        "evaporated milk",
    ],
)
def test_other_milk_names_are_left_alone(name: str) -> None:
    assert resolve_category(name) != "beverages"


@pytest.mark.parametrize("module", [receipt_ingest, product_ingest])
@pytest.mark.parametrize(
    ("name", "source", "category"),
    [
        ("Soy Milk", "dry_goods", "beverages"),
        ("Soy Milk", "dairy", "beverages"),
        ("Whole Milk", "dry_goods", "dairy"),
    ],
)
def test_ingest_puts_milk_in_the_fridge(
    module: object, name: str, source: str, category: str
) -> None:
    node = (
        receipt_ingest.normalize_receipt_items
        if module is receipt_ingest
        else product_ingest.normalize_product
    )
    state = {"parsed_items": [{"name": name, "category": source, "quantity": 1, "unit": "item"}]}
    item = node(state)["normalized_items"][0]  # type: ignore[arg-type]
    assert (item["category"], item["storage_location"]) == (category, "fridge")


@pytest.mark.parametrize("module", [receipt_ingest, product_ingest])
def test_ingest_keeps_condensed_milk_on_the_shelf(module: object) -> None:
    node = (
        receipt_ingest.normalize_receipt_items
        if module is receipt_ingest
        else product_ingest.normalize_product
    )
    state = {"parsed_items": [{"name": "Condensed Milk", "category": "dry_goods"}]}
    item = node(state)["normalized_items"][0]  # type: ignore[arg-type]
    assert (item["category"], item["storage_location"]) == ("dry_goods", "pantry")


def test_chat_expiry_node_puts_plant_milk_in_the_fridge() -> None:
    state = {"normalized_items": [{"name": "oat milk", "category": "dry_goods"}]}
    item = nodes.apply_expiry_heuristics(state)["normalized_items"][0]  # type: ignore[arg-type]
    assert (item["category"], item["storage_location"]) == ("beverages", "fridge")


def test_receipt_parser_calls_plant_milk_a_drink() -> None:
    with patch.object(receipt_parser, "normalize_to_library", side_effect=lambda n: n):
        result = receipt_parser.parse_receipt_items(
            receipt_parser.LLMReceiptOutput(items=[{"name": "SOY MILK"}])
        )
    assert result.items[0].category.value == "beverages"
    assert result.items[0].location.value == "fridge"
