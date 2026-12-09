"""Independent Linux/CUDA worker. Run with one Uvicorn process behind HTTPS."""
import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass
import hmac
import json
import math
import os
from pathlib import Path
import resource
import shutil
import subprocess
from tempfile import mkdtemp
from time import perf_counter
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
import numpy as np
from PIL import Image, UnidentifiedImageError
from plyfile import PlyData, PlyElement
from starlette.background import BackgroundTask

from .app.engines import CUDA_CONTRACT, PROJECTIONS
REVISIONS = {"unisharp": "5263322553d3e6eff405976dc900bc5de36b7ba8",
             "flashworld": "424db4487de308a39e5137afbe85e7568a96193f"}
ENTRYPOINTS = {"unisharp": "scripts/infer_unisharp.py", "flashworld": "cli.py"}
MAX_UPLOAD = 30 * 1024 * 1024
Image.MAX_IMAGE_PIXELS = 12_000_000


@dataclass(frozen=True)
class Environment:
    repo: Path
    python: Path
    checkpoint: Path

    @classmethod
    def ready(cls, engine):
        prefix = f"SPATIAL_{engine.upper()}_"
        values = [os.environ.get(prefix + name) for name in ("REPO", "PYTHON", "CHECKPOINT")]
        if not all(values):
            return None
        paths = cls(*(Path(value).expanduser().absolute() for value in values))
        if not all(path.is_file() for path in
                   (paths.repo / ENTRYPOINTS[engine], paths.python, paths.checkpoint)):
            return None
        # Keep the virtualenv interpreter symlink intact so Python finds pyvenv.cfg.
        revision = subprocess.check_output(["git", "-C", paths.repo, "rev-parse", "HEAD"],
                                           text=True, timeout=10).strip()
        if revision != REVISIONS[engine]:
            raise RuntimeError(f"{engine} checkout must be pinned to {REVISIONS[engine]}")
        probe = "import torch, gsplat; assert torch.cuda.is_available(), 'CUDA unavailable'; "
        if engine == "unisharp":
            probe += "import sys; sys.path.insert(0, 'UniK3D'); import unik3d, unisharp.models.unisharp_feature"
        else:
            probe += "from app import GenerationSystem"
        subprocess.run([paths.python, "-c", probe], cwd=paths.repo, check=True, timeout=60)
        return paths


def source_focal(width, fov):
    return width / (2 * math.tan(math.radians(fov) / 2))


def unisharp_command(env, image, folder, projection, fov, size):
    camera = {"perspective": "perspective", "panorama": "panorama", "wide": "auto"}[projection]
    command = [env.python, env.repo / ENTRYPOINTS["unisharp"], "--checkpoint", env.checkpoint,
               "--image", image, "--out-dir", folder / "result", "--device", "cuda:0",
               "--camera", camera, "--save-ply"]
    if fov is not None:
        width, height = size
        resize = min(1, 768 / max(size))
        width, height = round(width * resize), round(height * resize)
        focal = source_focal(width, fov)
        command.extend(["--camera-intrinsics", str(focal), str(focal), str(width / 2), str(height / 2)])
    return command


def flashworld_command(env, image, folder, fov, size):
    width, height = size
    focal = source_focal(width, fov or 65)
    # Match the upstream center-crop preprocessing and keep the source pose first.
    factor = 704 / max(width, height)
    h = max(256, round(height * factor / 32) * 32)
    w = max(256, round(width * factor / 32) * 32)
    cameras = []
    for fraction in np.linspace(0, 1, 16):
        angle = .28 * fraction
        cameras.append({
            "quaternion": [math.cos(angle / 2), 0, math.sin(angle / 2), 0],
            "position": [math.sin(angle) * 1.20, .07 * fraction, -fraction * .32],
            "fx": focal, "fy": focal, "cx": width / 2, "cy": height / 2,
        })
    request = folder / "input"
    request.mkdir()
    (request / "scene.json").write_text(json.dumps({
        "image_prompt": str(image), "text_prompt": "", "resolution": [16, h, w],
        "image_index": 0, "cameras": cameras,
    }))
    command = [env.python, env.repo / ENTRYPOINTS["flashworld"], "--ckpt", env.checkpoint,
               "--input_dir", request, "--output_dir", folder / "result", "--ply"]
    for option in ("offload_t5", "offload_vae", "offload_transformer_during_vae"):
        if os.environ.get(f"SPATIAL_FLASHWORLD_{option.upper()}") == "1":
            command.append("--" + option)
    return command, focal


def normalize_flashworld(source, target):
    """Convert the official coefficient-major RUB PLY to RDF with channel-major 3DGS SH."""
    data = PlyData.read(source)["vertex"].data
    n_coefficients = sum(name.startswith("f_dc_") for name in data.dtype.names)
    degree = math.isqrt(n_coefficients // 3) - 1
    if degree not in (0, 1, 2) or n_coefficients != 3 * (degree + 1) ** 2:
        raise ValueError("Unsupported FlashWorld spherical harmonic encoding")
    base = [name for name in data.dtype.names if name not in
            {f"f_dc_{i}" for i in range(3, n_coefficients)}]
    names = base + [f"f_rest_{i}" for i in range(n_coefficients - 3)]
    out = np.empty(len(data), dtype=[(name, "<f4") for name in names])
    for name in base:
        out[name] = data[name]
    out["y"], out["z"] = -data["y"], -data["z"]
    # q_RDF = (0, 1, 0, 0) × q_RUB, applied to the ellipsoid-local frame.
    out["rot_0"], out["rot_1"], out["rot_2"], out["rot_3"] = (
        -data["rot_1"], data["rot_0"], -data["rot_3"], data["rot_2"])
    signs = (-1, -1, 1, -1, 1, 1, -1, 1)
    bands = n_coefficients // 3 - 1
    for channel in range(3):
        for coefficient in range(bands):
            out[f"f_rest_{channel * bands + coefficient}"] = (
                signs[coefficient] * data[f"f_dc_{3 * (coefficient + 1) + channel}"])
    PlyData([PlyElement.describe(out, "vertex")], byte_order="<").write(target)


def infer(engine, env, path, folder, projection, fov):
    start = perf_counter()
    with Image.open(path, formats=["JPEG"]) as image:
        size = image.size
        image.verify()
    if projection == "panorama" and abs(size[0] / size[1] - 2) > .07:
        raise ValueError("Expected an equirectangular panorama")
    if engine == "unisharp":
        command = unisharp_command(env, path, folder, projection, fov, size)
    else:
        command, focal = flashworld_command(env, path, folder, fov, size)
    # The child writes complete results into a per-request directory.
    subprocess.run(command, cwd=env.repo, check=True, timeout=780)
    target = folder / "canonical.ply"
    if engine == "unisharp":
        source = next((folder / "result").glob("*/gaussians.ply"))
        source_metadata = json.loads(source.with_name("metadata.json").read_text())
        camera = source_metadata["camera_kind"]
        header = PlyData.read(source)
        reported_focal = float(header["intrinsic"].data["intrinsic"][0])
        focal = reported_focal * size[0] / source_metadata["width"] if camera != "panorama" else size[0] * .20
        scale_kind = "UniSHARP predicted metric"
        source.replace(target)
    else:
        normalize_flashworld(folder / "result/scene/gaussians.ply", target)
        camera, scale_kind = "perspective", "camera-path units"
    return target, {
        "X-Spatial-Contract": CUDA_CONTRACT, "X-Spatial-Revision": REVISIONS[engine],
        "X-Spatial-Focal-Px": str(focal), "X-Spatial-Scale": scale_kind, "X-Spatial-Camera": camera,
        "X-Spatial-Seconds": str(perf_counter() - start),
        "X-Spatial-Rss": str(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024),
    }


@asynccontextmanager
async def lifespan(app):
    app.state.token = os.environ.get("SPATIAL_CUDA_TOKEN", "")
    if len(app.state.token) < 24:
        raise RuntimeError("Set SPATIAL_CUDA_TOKEN to a random token of at least 24 characters")
    app.state.engines = {}
    for engine in REVISIONS:
        try:
            env = await run_in_threadpool(Environment.ready, engine)
        except (OSError, subprocess.SubprocessError, RuntimeError) as error:
            print(f"{engine} unavailable: {error}", flush=True)
        else:
            if env is not None:
                app.state.engines[engine] = env
    app.state.gpu = asyncio.Lock()
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def authenticate(request):
    expected = ("Bearer " + request.app.state.token).encode()
    if not hmac.compare_digest(request.headers.get("authorization", "").encode(), expected):
        raise HTTPException(401, "Invalid CUDA worker token")


@app.get("/v1/engines")
async def engines(request: Request):
    authenticate(request)
    return {"contract": CUDA_CONTRACT, "engines": list(app.state.engines)}


@app.post("/v1/inference/{engine}")
async def inference(engine: Literal["unisharp", "flashworld"], request: Request,
                    projection: Literal["perspective", "wide", "panorama"] = "perspective",
                    fov: float | None = None):
    authenticate(request)
    env = app.state.engines.get(engine)
    if env is None:
        raise HTTPException(503, "Engine is unavailable")
    if request.headers.get("content-type") != "image/jpeg":
        raise HTTPException(415, "Expected normalized JPEG")
    if projection not in PROJECTIONS[engine] or (fov is not None and
            (projection == "panorama" or not 15 <= fov <= 165)):
        raise HTTPException(422, "Invalid camera parameters")
    if app.state.gpu.locked():
        raise HTTPException(429, "CUDA worker is busy")
    folder = Path(mkdtemp(prefix="spatial-cuda-"))
    try:
        async with app.state.gpu:
            photo = folder / "source.jpg"
            size = 0
            with photo.open("wb") as handle:
                async for block in request.stream():
                    size += len(block)
                    if size > MAX_UPLOAD:
                        raise HTTPException(413, "Photo exceeds CUDA worker limit")
                    handle.write(block)
            try:
                path, headers = await run_in_threadpool(infer, engine, env, photo, folder, projection, fov)
            except (UnidentifiedImageError, Image.DecompressionBombError, ValueError) as error:
                raise HTTPException(422, "Invalid input or model output") from error
        return FileResponse(path, media_type="application/octet-stream", headers=headers,
                            background=BackgroundTask(shutil.rmtree, folder, ignore_errors=True))
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
