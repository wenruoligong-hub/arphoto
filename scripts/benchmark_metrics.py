"""Compute comparable reference and novel-view coverage metrics from the Spark benchmark."""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, sobel


def luminance(rgb):
    return rgb[..., :3] @ (0.2126, 0.7152, 0.0722)


def image_metrics(directory):
    report = {}
    for frame in sorted(directory.glob("bench-*.png")):
        with Image.open(frame) as render:
            rgba = np.asarray(render.convert("RGBA"), dtype=np.float32) / 255
        gray = luminance(rgba)
        opaque = rgba[..., 3] > .95
        edges = sobel(gray, 0) ** 2 + sobel(gray, 1) ** 2
        metric = {
            "alpha_under_half_pct": float((rgba[..., 3] < .50).mean() * 100),
            "opaque_luma_edge_energy": float(edges[opaque].mean()) if opaque.any() else None,
        }
        if frame.stem.endswith("-reference"):
            with Image.open(directory / "photo.jpg") as photo:
                resized = photo.convert("RGB").resize((rgba.shape[1], rgba.shape[0]), Image.Resampling.LANCZOS)
                expected = np.asarray(resized, dtype=np.float32) / 255
            error = np.mean((expected - rgba[..., :3]) ** 2)
            metric["psnr_db"] = float(-10 * np.log10(max(error, 1e-10)))
            expected = luminance(expected)
            u, v = gaussian_filter(expected, 1.5), gaussian_filter(gray, 1.5)
            uu = gaussian_filter(expected ** 2, 1.5) - u ** 2
            vv = gaussian_filter(gray ** 2, 1.5) - v ** 2
            uv = gaussian_filter(expected * gray, 1.5) - u * v
            metric["ssim_luma"] = float(((2*u*v+.0001) * (2*uv+.0009) /
                                          ((u*u+v*v+.0001) * (uu+vv+.0009))).mean())
        report[frame.stem.removeprefix("bench-")] = metric
    if not report:
        raise ValueError(f"No rendered views in {directory}")
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, nargs="+")
    args = parser.parse_args()
    for directory in args.directory:
        report = image_metrics(directory)
        (directory / "image-metrics.json").write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
