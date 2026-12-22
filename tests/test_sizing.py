import pytest

from backend import catalog, sizing

SHIRT = catalog.get_product("blue-oxford")


def test_regular_fit():
    assert sizing.recommend_size(SHIRT, 96)["size"] == "M"


def test_loose_fit_goes_bigger():
    assert sizing.recommend_size(SHIRT, 96, "loose")["size"] == "L"


def test_broad_shoulders_are_considered():
    assert sizing.recommend_size(SHIRT, 96, shoulder_cm=48)["size"] == "L"


def test_no_size_fits():
    assert sizing.recommend_size(SHIRT, 150)["size"] is None
    assert sizing.recommend_size(SHIRT, 65)["size"] is None


def test_bad_input():
    with pytest.raises(ValueError):
        sizing.recommend_size(SHIRT, 10)
