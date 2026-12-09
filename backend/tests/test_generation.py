import json

import numpy as np
from plyfile import PlyData, PlyElement

from backend.app.assets import normalize_marble
from backend.tests.test_api import client  # reused FastAPI fixture

from backend.cuda_worker import normalize_flashworld


def test_generation_cache_and_remote_opt_in(client, monkeypatch):
    from backend.tests.test_api import pair, png

    for name in ("SPATIAL_CUDA_URL", "SPATIAL_CUDA_TOKEN", "SPATIAL_MARBLE_KEY"):
        monkeypatch.delenv(name, raising=False)
    pair(client)
    models = {model["id"]: model for model in client.get("/api/capabilities").json()["engines"]}
    assert models["unisharp"]["projections"] == ["perspective", "wide", "panorama"]
    assert not models["flashworld"]["available"]

    def upload(**settings):
        return client.post("/api/jobs", data={"generation": json.dumps(settings)},
                           files={"photo": ("source.png", png(), "image/png")})

    baseline = upload().json()
    dense = upload(profile="patch", budget=2_000_000).json()
    assert baseline["id"] != dense["id"]
    assert dense["generation"]["budget"] == 2_000_000
    assert upload(profile="patch", budget=2_000_000).json()["cached"] is True
    assert upload(profile="patch").status_code == 422
    assert upload(projection="panorama").status_code == 422
    assert upload(engine="unisharp", projection="panorama").status_code == 409
    assert upload(engine="unisharp", projection="panorama", remote_consent=True).status_code == 409
    assert len(client.get("/api/jobs").json()) == 2


def test_normalization_uses_axis_scale_rotation_and_coefficient_conventions(tmp_path):
    from backend.app.assets import PROPERTIES

    source = tmp_path / "source.ply"
    output = tmp_path / "normalized.ply"
    raw = np.zeros(1, dtype=[(key, "<f4") for key in
                             (*PROPERTIES, *(f"f_dc_{i}" for i in range(3, 12)))])
    raw["rot_0"], raw["y"], raw["z"] = 1, 2, -4
    for i in range(3, 12):
        raw[f"f_dc_{i}"] = i
    PlyData([PlyElement.describe(raw, "vertex")], byte_order="<").write(source)
    normalize_flashworld(source, output)
    point = PlyData.read(output)["vertex"].data[0]
    assert (point["y"], point["z"], point["rot_1"]) == (-2, 4, 1)
    np.testing.assert_equal([point[f"f_rest_{i}"] for i in range(9)], [-3,-6,9,-4,-7,10,-5,-8,11])
    normalize_marble(source, output, {"metric_scale_factor": 2, "ground_plane_offset": .4})
    point = PlyData.read(output)["vertex"].data[0]
    np.testing.assert_allclose([point["y"], point["z"], point["scale_0"]], [3.6, -8, np.log(2)])


def test_single_photo_upload_rejects_removed_training(client):
    from backend.tests.test_api import pair, png

    pair(client)
    capabilities = client.get("/api/capabilities").json()
    assert "multiview" not in capabilities
    assert all(model["id"] != "multiview" for model in capabilities["engines"])
    photo = ("view.png", png(), "image/png")
    removed = client.post("/api/jobs", data={"generation": '{"engine":"multiview"}'},
                          files={"photo": photo})
    assert removed.status_code == 422
    multiple = client.post("/api/jobs", files=[("photo", photo), ("photo", photo)])
    assert multiple.status_code == 400
    assert client.get("/api/jobs").json() == []


def test_existing_multiview_scene_remains_readable(client):
    from backend.app.config import ASSET_TYPES
    from backend.tests.test_api import pair, send

    pair(client)
    job_id = send(client).json()["id"]
    store = client.app.state.store
    with store.connect() as db:
        db.execute("UPDATE jobs SET stage='completed',generation=? WHERE id=?",
                   ('{"engine":"multiview","projection":"perspective","remote_consent":false}', job_id))
    output = store.outputs / job_id
    output.mkdir()
    for name in ASSET_TYPES:
        (output / name).write_text("{}" if name == "metadata.json" else "existing asset")

    response = client.get("/api/scenes")
    assert response.status_code == 200
    [scene] = response.json()
    assert scene["generation"] == {"engine": "multiview", "projection": "perspective"}
    assert client.get(scene["assets"]["original.ply"]).content == b"existing asset"
