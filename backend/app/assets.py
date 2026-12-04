from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import numpy as np
from plyfile import PlyData, PlyElement

from .config import DETAIL_ASSET, ROAM_ASSET, ROOT
from .roam import support_points

POSITION = ("x", "y", "z")
COLOR = ("f_dc_0", "f_dc_1", "f_dc_2")
SCALE = ("scale_0", "scale_1", "scale_2")
ROTATION = ("rot_0", "rot_1", "rot_2", "rot_3")
PROPERTIES = (*POSITION, *COLOR, "opacity", *SCALE, *ROTATION)


def columns(vertices, names):
    return np.column_stack([vertices[name] for name in names])


def read_gaussians(source: Path):
    vertices = PlyData.read(source)["vertex"].data
    if not set(PROPERTIES).issubset(vertices.dtype.names or ()) or not len(vertices):
        raise ValueError("SHARP PLY is missing Gaussian attributes")

    xyz = columns(vertices, POSITION)
    scale = columns(vertices, SCALE)
    quaternion = columns(vertices, ROTATION)
    color = columns(vertices, COLOR)
    norms = np.linalg.norm(quaternion, axis=1)
    logits = np.clip(vertices["opacity"], -20, 20)
    valid = (
        np.isfinite(xyz).all(axis=1) & (np.abs(xyz).max(axis=1) < 4000) & (xyz[:, 2] > 0)
        & np.isfinite(scale).all(axis=1) & (scale.max(axis=1) < 8)
        & np.isfinite(color).all(axis=1) & np.isfinite(norms) & (norms > 0.001)
        & np.isfinite(logits)
    )
    if not valid.any():
        raise ValueError("SHARP PLY contains no valid Gaussian splats")
    return vertices, xyz, scale, quaternion, norms, logits, valid


def write_compressed(destination, vertices, indexes, logits, quaternion, norms):
    clean = np.empty(len(indexes), dtype=[(name, "<f4") for name in PROPERTIES])
    for name in PROPERTIES:
        clean[name] = vertices[name][indexes]
    clean["opacity"] = logits[indexes]
    for index, name in enumerate(ROTATION):
        clean[name] = quaternion[indexes, index] / norms[indexes]

    # Keep old readers on the previous file until the new asset is fully validated.
    with TemporaryDirectory(dir=destination.parent, prefix=".splat-") as temp:
        directory = Path(temp)
        intermediate = directory / "input.ply"
        compressed = directory / destination.name
        PlyData([PlyElement.describe(clean, "vertex")], byte_order="<").write(intermediate)
        result = subprocess.run(
            [str(ROOT / "frontend/node_modules/.bin/splat-transform"), intermediate, compressed],
            capture_output=True, text=True, timeout=120,
        )
        if result.returncode or not compressed.is_file() or compressed.stat().st_size < 128:
            raise RuntimeError(f"Splat compression failed: {result.stderr[-2000:]}")
        compressed_data = PlyData.read(compressed)
        if compressed_data["vertex"].count != len(clean) or "chunk" not in compressed_data:
            raise RuntimeError("Compressed PLY failed vertex/chunk validation")
        byte_count = compressed.stat().st_size
        compressed.replace(destination)
    return byte_count


def build_detail_asset(source: Path, destination: Path):
    vertices, _, _, quaternion, norms, logits, valid = read_gaussians(source)
    indexes = np.flatnonzero(valid)
    byte_count = write_compressed(destination / DETAIL_ASSET, vertices, indexes, logits, quaternion, norms)
    return {"detail_gaussians": len(indexes), "detail_bytes": byte_count}


def write_roam_asset(vertices, xyz, visible, destination, focal_px, size):
    added = support_points(xyz, visible, destination / "photo.jpg", focal_px, size, vertices.dtype)
    if not len(added):
        return {}
    count = write_compressed(destination / ROAM_ASSET, added, np.arange(len(added)),
                             added["opacity"], columns(added, ROTATION), np.ones(len(added)))
    return {"roam_gaussians": len(added), "roam_bytes": count}


def build_roam_asset(source: Path, destination: Path, focal_px: float, size: tuple[int, int]):
    vertices, xyz, _, _, _, logits, valid = read_gaussians(source)
    return write_roam_asset(vertices, xyz, valid & (logits >= -.6), destination, focal_px, size)


def optimize(source: Path, destination: Path, focal_px: float, size: tuple[int, int],
             budget=550_000):
    vertices, xyz, scale, quaternion, norms, logits, valid = read_gaussians(source)
    alpha = 1 / (1 + np.exp(-logits))
    full = xyz[valid]
    visible = valid & (alpha >= 0.018)
    if not visible.any():
        visible = valid
    indexes = np.flatnonzero(visible)
    if len(indexes) > budget:
        # Allocate representation across photo tiles and relative depth. Within each
        # stratum prioritize visible opacity and projected footprint, with a cap
        # that keeps a few oversized Gaussians from consuming the mobile budget.
        points = xyz[indexes]
        log_depth = np.log(points[:, 2])
        lo, hi = np.percentile(log_depth, [2, 98])
        depth = np.clip((log_depth - lo) / max(hi - lo, 1e-5), 0, .999)
        uv = points[:, :2] / points[:, 2:3] * focal_px / np.asarray(size) + 0.5
        tile = (np.clip(uv, 0, .999) * 48).astype(np.int32)
        group = (tile[:, 0] * 48 + tile[:, 1]) * 8 + (depth * 8).astype(np.int32)
        top_scales = np.sort(scale[indexes], axis=1)[:, 1:]
        footprint = np.exp(top_scales.sum(axis=1)) * (focal_px / points[:, 2]) ** 2
        score = alpha[indexes] * np.sqrt(np.minimum(footprint, 96))
        by_group = np.lexsort((-score, group))
        sorted_group = group[by_group]
        ranks = np.arange(len(indexes))
        starts = np.maximum.accumulate(np.where(np.r_[True, np.diff(sorted_group) != 0], ranks, 0))
        counts = np.bincount(group, minlength=48 * 48 * 8)
        coverage = (ranks - starts) / np.sqrt(counts[sorted_group])
        priority = score[by_group] / (1 + coverage)
        best = by_group[np.argpartition(priority, -budget)[-budget:]]
        indexes = np.sort(indexes[best])

    mobile_bytes = write_compressed(destination / "mobile.compressed.ply",
                                    vertices, indexes, logits, quaternion, norms)
    detail_indexes = np.flatnonzero(valid)
    detail_bytes = write_compressed(destination / DETAIL_ASSET,
                                     vertices, detail_indexes, logits, quaternion, norms)
    roam = write_roam_asset(vertices, xyz, valid & (logits >= -.6), destination, focal_px, size)

    bounds = np.percentile(xyz[visible], [8, 92], axis=0)
    center = np.median(xyz[visible], axis=0)
    if not np.isfinite(bounds).all() or np.max(bounds[1] - bounds[0]) < 1e-6:
        raise ValueError("Degenerate Gaussian bounds")
    return {
        "gaussians": len(vertices), "mobile_gaussians": len(indexes),
        "invalid_gaussians": int((~valid).sum()),
        "original_bytes": source.stat().st_size, "mobile_bytes": mobile_bytes,
        "detail_gaussians": len(detail_indexes), "detail_bytes": detail_bytes,
        **roam,
        "bounds": [full.min(axis=0).tolist(), full.max(axis=0).tolist()],
        "display_bounds": bounds.tolist(), "center": center.tolist(),
        "coordinates": "OpenCV RDF; rotate pi about X for Three.js RUB",
        "quaternion": "wxyz", "color": "sRGB SH DC", "opacity": "logit", "scale": "natural log",
    }
