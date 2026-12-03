import json
import os
from pathlib import Path
import subprocess
import sys

import numpy as np
from PIL import Image
from plyfile import PlyData
import pytest

from backend.app.assets import PROPERTIES
from backend.app.config import DETAIL_ASSET, ROOT, checkpoint


def verify_assets(path: Path):
    metadata = json.loads((path / "metadata.json").read_text())
    original = PlyData.read(path / "original.ply")
    vertex = original["vertex"].data
    assert set(PROPERTIES).issubset(vertex.dtype.names)
    assert len(vertex) == metadata["gaussians"] and len(vertex) > 100_000
    coords = np.column_stack([vertex["x"], vertex["y"], vertex["z"]])
    assert np.isfinite(coords).all() and coords[:, 2].min() > 0
    assert np.linalg.norm(np.ptp(coords, axis=0)) > .01
    normalized = np.linalg.norm(np.column_stack([vertex[f"rot_{i}"] for i in range(4)]), axis=1)
    assert np.percentile(np.abs(normalized - 1), 99) < .002
    mobile = PlyData.read(path / "mobile.compressed.ply")
    assert mobile["vertex"].count == metadata["mobile_gaussians"]
    assert "chunk" in mobile
    assert (path / "mobile.compressed.ply").stat().st_size == metadata["mobile_bytes"]
    detail = PlyData.read(path / DETAIL_ASSET)
    assert detail["vertex"].count == metadata["detail_gaussians"]
    assert "chunk" in detail
    assert metadata["detail_gaussians"] == metadata["gaussians"] - metadata["invalid_gaussians"]
    assert (path / DETAIL_ASSET).stat().st_size == metadata["detail_bytes"]
    assert metadata["mobile_bytes"] <= metadata["detail_bytes"] < metadata["original_bytes"]
    assert Image.open(path / "thumbnail.webp").format == "WEBP"
    assert not Image.open(path / "photo.jpg").getexif()
    return metadata


def test_deployed_example_assets():
    path = os.environ.get("SPATIAL_REAL_ASSET")
    if not path:
        pytest.skip("Run through scripts/test.sh or set SPATIAL_REAL_ASSET to a real scene directory")
    metadata = verify_assets(Path(path))
    assert metadata["inference_seconds"] > 0


def test_fresh_mps_sharp(tmp_path):
    if os.environ.get("SPATIAL_TEST_MPS") != "1":
        pytest.skip("Set SPATIAL_TEST_MPS=1 to execute fresh Apple SHARP MPS inference")
    import torch

    assert torch.backends.mps.is_available()
    assert checkpoint().is_file()
    output = tmp_path / "out"
    result = subprocess.run(
        [sys.executable, "-m", "backend.app.reconstruct", str(ROOT/"data/cache/demo.jpg"), str(output), "--device", "mps"],
        cwd=ROOT, capture_output=True, text=True,
        env={**os.environ, "PYTORCH_ENABLE_MPS_FALLBACK": "1", "PYTHONUNBUFFERED": "1"}, timeout=180,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert '"stage": "inference", "device": "mps"' in result.stdout
    metadata = verify_assets(output)
    assert metadata["device"] == "mps" and metadata["fallback_reason"] is None
