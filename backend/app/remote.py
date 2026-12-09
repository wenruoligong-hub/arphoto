"""Opt-in remote generation adapters. Credentials remain on the Mac."""
import base64
import json
import math
import os
from pathlib import Path
from time import perf_counter, sleep
from urllib.parse import quote, urlsplit

import httpx

from .engines import CUDA_CONTRACT, worker_url

MARBLE_API = "https://api.worldlabs.ai/marble/v1"
MAX_ASSET_BYTES = 1_500_000_000


class RemoteError(RuntimeError):
    pass


def checked(response):
    if not response.is_success:
        raise RemoteError(f"远程推理服务返回 HTTP {response.status_code}。")
    return response


def receive(response, path):
    checked(response)
    size = 0
    with path.open("wb") as out:
        for chunk in response.iter_bytes(1024 * 1024):
            size += len(chunk)
            if size > MAX_ASSET_BYTES:
                raise RemoteError("远程高斯文件超过大小限制。")
            out.write(chunk)
    if size < 128:
        raise RemoteError("远程高斯文件为空或不完整。")


def cuda_inference(client, image, output, options):
    base = worker_url()
    headers = {"Authorization": "Bearer " + os.environ["SPATIAL_CUDA_TOKEN"]}
    health = checked(client.get(f"{base}/v1/engines", headers=headers, timeout=12)).json()
    if health.get("contract") != CUDA_CONTRACT or options.engine not in health.get("engines", []):
        raise RemoteError("CUDA 服务没有启用此模型，或接口版本不匹配。")
    params = {"projection": options.projection}
    if options.fov is not None:
        params["fov"] = options.fov
    with image.open("rb") as photo:
        with client.stream("POST", f"{base}/v1/inference/{options.engine}", params=params,
                           headers={**headers, "Content-Type": "image/jpeg"}, content=iter(lambda: photo.read(1 << 20), b""),
                           timeout=httpx.Timeout(850, connect=12)) as response:
            checked(response)
            if response.headers.get("X-Spatial-Contract") != CUDA_CONTRACT:
                raise RemoteError("CUDA 服务返回了未知的高斯格式。")
            receive(response, output / "original.ply")
            return {
                "engine_revision": response.headers["X-Spatial-Revision"],
                "focal_px": float(response.headers["X-Spatial-Focal-Px"]),
                "scale_kind": response.headers["X-Spatial-Scale"],
                "projection_model": response.headers["X-Spatial-Camera"],
                "worker_seconds": float(response.headers["X-Spatial-Seconds"]),
                "worker_peak_rss_bytes": int(response.headers["X-Spatial-Rss"]),
            }


def marble_inference(client, image, output, options):
    from .assets import convert_splats, normalize_marble

    headers = {"WLT-Api-Key": os.environ["SPATIAL_MARBLE_KEY"]}
    request = {
        "model": "marble-1.1", "permission": {"public": False},
        "world_prompt": {"type": "image", "is_pano": options.projection == "panorama",
                         "image_prompt": {"source": "data_base64", "extension": "jpg",
                                          "data_base64": base64.b64encode(image.read_bytes()).decode("ascii")}},
    }
    operation = checked(client.post(f"{MARBLE_API}/worlds:generate", headers=headers, json=request)).json()
    operation_id = quote(operation["operation_id"], safe="")
    deadline = perf_counter() + 700
    while not operation.get("done"):
        if perf_counter() > deadline:
            raise RemoteError("Marble 生成超时，请在 World Labs 检查该任务。")
        sleep(5)
        operation = checked(client.get(f"{MARBLE_API}/operations/{operation_id}", headers=headers)).json()
    if operation.get("error") or not operation.get("response", {}).get("world_id"):
        raise RemoteError("Marble 未返回可用的世界。")
    world_id = quote(operation["response"]["world_id"], safe="")
    world = checked(client.get(f"{MARBLE_API}/worlds/{world_id}", headers=headers)).json()
    splats = world["assets"]["splats"]
    url = splats["spz_urls"]["full_res"]
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.hostname != "cdn.marble.worldlabs.ai" or parts.username or parts.password:
        raise RemoteError("Marble 返回了未受信任的资产地址。")
    original = output / ".marble.spz"
    with client.stream("GET", url) as response:
        receive(response, original)
    raw = output / ".marble.ply"
    convert_splats(original, raw)
    semantics = splats["semantics_metadata"]
    normalize_marble(raw, output / "original.ply", semantics)
    raw.unlink()
    original.unlink()
    return {"scale_kind": "provider metric, ground-aligned", "projection_model": "generated-world",
            "provider_world_id": world_id, "engine_revision": world.get("model") or "marble-1.1",
            "camera_calibrated": False, "preview_origin": [0, -float(semantics["ground_plane_offset"]), 0]}


def reconstruct_remote(source: Path, output: Path, options, stage):
    from .assets import optimize
    from .images import prepare_image
    from .reconstruct import peak_rss_bytes

    started = perf_counter()
    device = "marble-api" if options.engine == "marble" else "remote-cuda"
    output.mkdir(parents=True, exist_ok=True)
    stage("preprocessing", device=device)
    size, _, _ = prepare_image(source, output, max_side=2400)
    if options.projection == "panorama" and abs(size[0] / size[1] - 2) > .07:
        raise RemoteError("360° 全景图须为约 2:1 的等距柱状投影。")
    stage("inference", device=device)
    inference = perf_counter()
    try:
        with httpx.Client(timeout=35, follow_redirects=False, trust_env=False) as client:
            adapter = marble_inference if options.engine == "marble" else cuda_inference
            info = adapter(client, output / "photo.jpg", output, options)
    except httpx.TransportError as error:
        raise RemoteError("远程服务连接中断或超时。") from error
    except (KeyError, TypeError, ValueError) as error:
        raise RemoteError("远程服务返回的高斯资产描述不完整。") from error
    inference_seconds = perf_counter() - inference
    focal = info.pop("focal_px", size[0] * .8)
    if not math.isfinite(focal) or not 0 < focal < 100 * size[0]:
        raise RemoteError("远程模型返回了无效的预览内参。")
    stage("optimizing", device=device)
    metadata = optimize(output / "original.ply", output, focal, size, target=options.budget,
                        extra_assets=True, spherical=True, roam=False)
    metadata.update(
        device=device, pipeline=options.pipeline, generation=options.model_dump(exclude={"remote_consent"}),
        image_size=size, focal_px=focal, inference_seconds=inference_seconds,
        total_seconds=perf_counter() - started, peak_rss_bytes=peak_rss_bytes(), **info,
    )
    (output / "metadata.json").write_text(json.dumps(metadata, indent=2, allow_nan=False) + "\n")
    stage("completed", device=device)
