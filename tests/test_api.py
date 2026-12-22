from fastapi.testclient import TestClient

from backend.main import app

client = TestClient(app)


def test_products_and_page():
    assert len(client.get("/api/products").json()) == 16
    assert "Try this on live" in client.get("/").text


def test_page_files_are_rechecked():
    # Browsers must check for a newer copy, so edits show up straight away.
    assert client.get("/styles.css").headers["cache-control"] == "no-cache"


def test_validation():
    body = {"product_id": "blue-oxford", "chest_cm": 5}
    assert client.post("/api/recommend-size", json=body).status_code == 422
    body = {"product_id": "nope", "chest_cm": 96}
    assert client.post("/api/recommend-size", json=body).status_code == 404
