from io import BytesIO
from pathlib import Path
import time

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pillow_heif import register_heif_opener

from backend.app.main import create_app

TOKEN = "a-local-test-token-with-entropy"


def png():
    data = BytesIO()
    Image.new("RGB", (140, 95), (82, 134, 161)).save(data, format="PNG")
    return data.getvalue()


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SPATIAL_PAIR_CODE", TOKEN)
    with TestClient(create_app(tmp_path, start_worker=False), base_url="https://testserver") as test:
        yield test


def pair(client):
    response = client.post("/api/session", json={"code": TOKEN})
    assert response.status_code == 200
    assert "HttpOnly" in response.headers["set-cookie"]
    assert "Secure" in response.headers["set-cookie"]
    assert "SameSite=strict" in response.headers["set-cookie"]


def send(client, content=None, name="test.png"):
    return client.post("/api/jobs", files={"photo": (name, png() if content is None else content, "image/png")})


def test_access_and_host_origin(client):
    assert client.get("/api/health").json()["status"] == "ok"
    assert client.get("/api/diagnostics").status_code == 401
    assert client.get("/api/scenes").status_code == 401
    assert client.post("/api/session", json={"code": "a-wrong-local-test-token"}).status_code == 403
    assert client.get("/api/health", headers={"Host": "external.invalid"}).status_code == 400
    pair(client)
    assert client.get("/api/diagnostics").json()["https"] is True
    assert client.get("/api/scenes", headers={"Origin": "https://external.invalid"}).status_code == 403
    assert client.get("/api/health", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403


def test_upload_cache_cancel_and_retry(client):
    pair(client)
    first = send(client, name="../../Private.png")
    assert first.status_code == 202
    job = first.json()
    assert job["title"] == "Private"
    assert job["stage"] == "queued"
    duplicate = send(client).json()
    assert duplicate["id"] == job["id"] and duplicate["cached"] is True
    assert client.get(f"/api/jobs/{job['id']}").json()["stage"] == "queued"
    assert client.get(f"/api/jobs/{job['id']}/assets").status_code == 404
    assert client.delete(f"/api/jobs/{job['id']}").json()["stage"] == "cancelled"
    assert client.delete(f"/api/jobs/{job['id']}").status_code == 409
    second = send(client).json()
    assert job["id"] != second["id"] and second["cached"] is False


def test_validation_and_size(client, monkeypatch):
    pair(client)
    assert send(client, b"not a png").status_code == 422
    assert send(client, png()[:45]).status_code == 422
    assert client.post("/api/jobs", content=b"xxx").status_code == 415
    assert client.get("/api/scenes/not-a-uuid/asset/original.ply").status_code == 422
    assert client.get("/api/scenes/%2e%2e%2Fjobs/asset/rootCA-key.pem").status_code == 404
    monkeypatch.setenv("SPATIAL_UPLOAD_MB", "1")
    assert send(client, b"0"*(1048576+1)).status_code == 413
    assert send(client, b"0"*(1200000)).status_code == 413

    def stream():
        yield b'--limit\r\nContent-Disposition: form-data; name="photo"; filename="large.png"\r\n\r\n'
        for _ in range(12):
            yield b'0' * 110000
        yield b"\r\n--limit--\r\n"

    response = client.post("/api/jobs", content=stream(),
                           headers={"Content-Type": "multipart/form-data; boundary=limit"})
    assert response.status_code == 413


@pytest.mark.parametrize("format_name,name", [("JPEG","a.jpeg"), ("WEBP","a.webp"), ("HEIF","a.heic")])
def test_supported_formats(client, format_name, name):
    register_heif_opener()
    pair(client)
    buffer = BytesIO()
    Image.new("RGB",(64,90),(64,120,74)).save(buffer,format=format_name)
    assert send(client, buffer.getvalue(), name).status_code == 202


def test_actual_worker_reports_missing_checkpoint(tmp_path, monkeypatch):
    monkeypatch.setenv("SPATIAL_PAIR_CODE", TOKEN)
    monkeypatch.setenv("SPATIAL_CHECKPOINT", str(tmp_path/"missing.pt"))
    with TestClient(create_app(tmp_path), base_url="https://testserver") as client:
        pair(client)
        job = send(client).json()
        for _ in range(150):
            reply = client.get(f"/api/jobs/{job['id']}").json()
            if reply["stage"] == "failed":
                break
            time.sleep(.05)
        assert reply["stage"] == "failed"
        assert "checkpoint is missing" in (tmp_path / "jobs" / f"{job['id']}.log").read_text()
        assert not (tmp_path / "uploads" / job["id"]).exists()
        assert client.get(f"/api/jobs/{job['id']}/assets").status_code == 404


def test_scene_assets_revalidate_instead_of_redownloading(client, tmp_path):
    import json
    from backend.app.jobs import JobStore
    pair(client)
    job = send(client).json()
    output = tmp_path / "outputs" / job["id"]
    output.mkdir(parents=True)
    for name in ("original.ply", "mobile.compressed.ply", "thumbnail.webp", "photo.jpg"):
        (output / name).write_bytes(b"x" * 64)
    (output / "metadata.json").write_text(json.dumps({"gaussians": 1}))
    JobStore(tmp_path).update(job["id"], "completed")
    first = client.get(f"/api/scenes/{job['id']}/asset/original.ply")
    assert first.status_code == 200 and first.headers["cache-control"] == "private, no-cache"
    again = client.get(f"/api/scenes/{job['id']}/asset/original.ply", headers={"If-None-Match": first.headers["etag"]})
    assert again.status_code == 304 and not again.content
