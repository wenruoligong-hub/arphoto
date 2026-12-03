import argparse
import fcntl
import json
import os
from pathlib import Path
import sys
import time


def stage(name, **fields):
    print("SPATIAL " + json.dumps({"stage": name, **fields}), flush=True)


def run(source: Path, output: Path, device_setting: str):
    from PIL import Image

    from .assets import optimize
    from .config import PIPELINE_VERSION, checkpoint
    from .images import prepare_image

    total_at = time.perf_counter()
    output.mkdir(parents=True, exist_ok=True)
    stage("preprocessing")
    (width, height), focal_35, focal_mm = prepare_image(source, output)

    import numpy as np
    import torch
    from sharp.cli.predict import predict_image
    from sharp.models import PredictorParams, create_predictor
    from sharp.utils.gaussians import save_ply
    from sharp.utils.io import convert_focallength

    torch.set_num_threads(min(6, os.cpu_count() or 2))
    use_mps = torch.backends.mps.is_available() and device_setting != "cpu"
    device = "mps" if use_mps else "cpu"
    if device_setting == "mps" and not use_mps:
        raise RuntimeError("PyTorch MPS is not available")
    if not checkpoint().is_file():
        raise FileNotFoundError("SHARP checkpoint is missing. Run scripts/bootstrap.sh.")
    focal = float(focal_35 or 0)
    if not 1 <= focal <= 1000:
        focal = float(focal_mm or 30)
        focal = focal * 8.4 if 0 < focal < 10 else focal
        focal = focal if 1 <= focal <= 1000 else 30
    focal_px = convert_focallength(width, height, focal)
    with Image.open(output / "photo.jpg") as photo:
        image = np.asarray(photo)
    stage("loading", device=device)
    load_at = time.perf_counter()
    predictor = create_predictor(PredictorParams())
    predictor.load_state_dict(torch.load(checkpoint(), weights_only=True, map_location="cpu"))
    predictor.eval().to(device)
    load_seconds = time.perf_counter() - load_at
    inference_at = time.perf_counter()
    stage("inference", device=device)
    try:
        gaussians = predict_image(predictor, image, focal_px, torch.device(device))
        if use_mps:
            torch.mps.synchronize()
    except (NotImplementedError, RuntimeError) as error:
        if device != "mps" or device_setting == "mps":
            raise
        reason = str(error).splitlines()[0][:240]
        print(f"MPS failed, retrying on CPU: {reason}", file=sys.stderr, flush=True)
    else:
        reason = None
    if reason:
        predictor.to("cpu")
        torch.mps.empty_cache()
        device = "cpu"
        inference_at = time.perf_counter()
        stage("inference", device=device, fallback=reason)
        gaussians = predict_image(predictor, image, focal_px, torch.device(device))

    inference_seconds = time.perf_counter() - inference_at
    del predictor
    stage("exporting", device=device)
    export_at = time.perf_counter()
    original = output / "original.ply"
    # The model outputs metric Gaussians. Export via Apple's original writer,
    # keeping scale, opacity, quaternion order and sRGB encoding untouched.
    save_ply(gaussians.to(torch.device("cpu")), focal_px, (height, width), original)
    del gaussians
    export_seconds = time.perf_counter() - export_at
    stage("optimizing", device=device)
    optimize_at = time.perf_counter()
    metadata = optimize(original, output, focal_px, (width, height))
    metadata.update(
        device=device, mps_operator_fallback=os.environ.get("PYTORCH_ENABLE_MPS_FALLBACK") == "1",
        fallback_reason=reason, pipeline=PIPELINE_VERSION, image_size=[width, height],
        focal_px=focal_px, inference_seconds=inference_seconds, load_seconds=load_seconds,
        export_seconds=export_seconds, optimization_seconds=time.perf_counter() - optimize_at,
        total_seconds=time.perf_counter() - total_at,
    )
    (output / "metadata.json").write_text(json.dumps(metadata, indent=2, allow_nan=False) + "\n")
    stage("completed", device=device)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("photo", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--device", choices=("auto", "mps", "cpu"), default="auto")
    args = parser.parse_args()
    from .config import data_root

    jobs = data_root() / "jobs"
    jobs.mkdir(parents=True, exist_ok=True)
    with (jobs / "inference.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        run(args.photo, args.output, args.device)


if __name__ == "__main__":
    main()
