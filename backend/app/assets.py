import gzip
from pathlib import Path
import struct
import subprocess
from tempfile import TemporaryDirectory

import numpy as np
from plyfile import PlyData, PlyElement

from .config import AR_ASSET, AR_BUDGET, AR_THRESHOLD, DETAIL_ASSET, PREVIEW_ASSET, ROAM_ASSET, SPZ_ASSET, ROOT
from .roam import support_points

POSITION = ("x", "y", "z")
COLOR = ("f_dc_0", "f_dc_1", "f_dc_2")
SCALE = ("scale_0", "scale_1", "scale_2")
ROTATION = ("rot_0", "rot_1", "rot_2", "rot_3")
PROPERTIES = (*POSITION, *COLOR, "opacity", *SCALE, *ROTATION)


def columns(vertices, names):
    return np.column_stack([vertices[name] for name in names])


def read_gaussians(source: Path, forward_only=True):
    vertices = PlyData.read(source)["vertex"].data
    if not set(PROPERTIES).issubset(vertices.dtype.names or ()) or not len(vertices):
        raise ValueError("Gaussian PLY is missing Gaussian attributes")

    xyz = columns(vertices, POSITION)
    scale = columns(vertices, SCALE)
    quaternion = columns(vertices, ROTATION)
    color = columns(vertices, COLOR)
    norms = np.linalg.norm(quaternion, axis=1)
    logits = np.clip(vertices["opacity"], -20, 20)
    valid = (
        np.isfinite(xyz).all(axis=1) & (np.abs(xyz).max(axis=1) < 4000) & ((xyz[:, 2] > 0) if forward_only else True)
        & np.isfinite(scale).all(axis=1) & (scale.max(axis=1) < 8)
        & np.isfinite(color).all(axis=1) & np.isfinite(norms) & (norms > 0.001)
        & ~np.isnan(vertices["opacity"])
    )
    if not valid.any():
        raise ValueError("Gaussian PLY contains no valid Gaussian splats")
    return vertices, xyz, scale, quaternion, norms, logits, valid


def write_compressed(destination, vertices, indexes, logits, quaternion, norms):
    sh = [name for name in vertices.dtype.names if name.startswith("f_rest_")]
    names = (*PROPERTIES, *sh)
    clean = np.empty(len(indexes), dtype=[(name, "<f4") for name in names])
    for name in names:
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


def write_roam_asset(vertices, xyz, visible, destination, focal_px, size, *, expanded=False):
    added = support_points(xyz, visible, destination / "photo.jpg", focal_px, size, vertices.dtype, expanded=expanded)
    if not len(added):
        return {}
    count = write_compressed(destination / ROAM_ASSET, added, np.arange(len(added)),
                             added["opacity"], columns(added, ROTATION), np.ones(len(added)))
    return {"roam_gaussians": len(added), "roam_bytes": count}


def build_roam_asset(source: Path, destination: Path, focal_px: float, size: tuple[int, int]):
    vertices, xyz, _, _, _, logits, valid = read_gaussians(source)
    return write_roam_asset(vertices, xyz, valid & (logits >= -.6), destination, focal_px, size)


def select_points(indexes, xyz, scale, alpha, focal_px, size, budget, spherical=False):
    if len(indexes) <= budget:
        return indexes
    points = xyz[indexes]
    distance = np.maximum(np.linalg.norm(points, axis=1) if spherical else points[:, 2], 1e-5)
    log_depth = np.log(distance)
    lo, hi = np.percentile(log_depth, [2, 98])
    depth = np.clip((log_depth - lo) / max(hi - lo, 1e-5), 0, .999)
    if spherical:
        uv = np.column_stack((np.arctan2(points[:, 0], points[:, 2]) / (2 * np.pi) + .5,
                              np.arcsin(np.clip(points[:, 1] / distance, -1, 1)) / np.pi + .5))
    else:
        uv = points[:, :2] / distance[:, None] * focal_px / np.asarray(size) + .5
    tile = (np.clip(uv, 0, .999) * 48).astype(np.int32)
    group = (tile[:, 0] * 48 + tile[:, 1]) * 8 + (depth * 8).astype(np.int32)
    top_scales = np.sort(scale[indexes], axis=1)[:, 1:]
    footprint = np.exp(top_scales.sum(axis=1)) * (focal_px / distance) ** 2
    score = alpha[indexes] * np.sqrt(np.minimum(footprint, 96))
    by_group = np.lexsort((-score, group))
    sorted_group = group[by_group]
    ranks = np.arange(len(indexes))
    starts = np.maximum.accumulate(np.where(np.r_[True, np.diff(sorted_group) != 0], ranks, 0))
    counts = np.bincount(group, minlength=48 * 48 * 8)
    coverage = (ranks - starts) / np.sqrt(counts[sorted_group])
    priority = score[by_group] / (1 + coverage)
    best = by_group[np.argpartition(priority, -budget)[-budget:]]
    return np.sort(indexes[best])


def build_ar_asset(source: Path, destination: Path, focal_px: float, size, spherical=False, budget=AR_BUDGET):
    """Write the photo AR copy of a large scene: the most visible Gaussians, spread over the image and depth."""
    vertices, xyz, scale, quaternion, norms, logits, valid = read_gaussians(source, not spherical)
    alpha = 1 / (1 + np.exp(-logits))
    visible = valid & (alpha >= .018)
    if int(visible.sum()) <= AR_THRESHOLD:
        (destination / AR_ASSET).unlink(missing_ok=True)
        return {}
    indexes = select_points(np.flatnonzero(visible), xyz, scale, alpha, focal_px, size, budget, spherical)
    byte_count = write_compressed(destination / AR_ASSET, vertices, indexes, logits, quaternion, norms)
    return {"ar_gaussians": len(indexes), "ar_bytes": byte_count}


def convert_splats(source, destination, *flags):
    result = subprocess.run(
        [str(ROOT / "frontend/node_modules/.bin/splat-transform"), source, destination, *flags],
        capture_output=True, text=True, timeout=240,
    )
    if result.returncode or not destination.is_file() or not destination.stat().st_size:
        raise RuntimeError(f"Splat conversion to {destination.suffix} failed: {result.stderr[-800:]}")


def optimize(source: Path, destination: Path, focal_px: float, size: tuple[int, int],
             budget=550_000, *, target=None, extra_assets=False, spherical=False, roam=True):
    vertices, xyz, scale, quaternion, norms, logits, valid = read_gaussians(source, not spherical)
    model_count = len(vertices)
    invalid_count = int((~valid).sum())
    alpha = 1 / (1 + np.exp(-logits))
    if target is not None:
        keep = select_points(np.flatnonzero(valid), xyz, scale, alpha, focal_px, size, target, spherical)
        if len(keep) != model_count:
            original = PlyData.read(source)
            temporary = source.with_name(".budget.ply")
            PlyData([PlyElement.describe(vertices[keep], "vertex"),
                     *(element for element in original.elements if element.name != "vertex")],
                    comments=original.comments, byte_order="<").write(temporary)
            temporary.replace(source)
            vertices, xyz, scale, quaternion, norms, logits, valid = read_gaussians(source, not spherical)
            alpha = 1 / (1 + np.exp(-logits))

    full = xyz[valid]
    effective = valid & (alpha >= .018)
    visible = effective if effective.any() else valid
    indexes = select_points(np.flatnonzero(visible), xyz, scale, alpha, focal_px, size, budget, spherical)
    mobile_bytes = write_compressed(destination / "mobile.compressed.ply",
                                    vertices, indexes, logits, quaternion, norms)
    detail_indexes = np.flatnonzero(valid)
    detail_bytes = write_compressed(destination / DETAIL_ASSET,
                                     vertices, detail_indexes, logits, quaternion, norms)
    assets = write_roam_asset(vertices, xyz, valid & (logits >= -.6), destination, focal_px, size,
                              expanded=extra_assets) if roam else {}
    if extra_assets:
        preview = select_points(indexes, xyz, scale, alpha, focal_px, size, 180_000, spherical)
        assets["preview_bytes"] = write_compressed(destination / PREVIEW_ASSET,
                                                    vertices, preview, logits, quaternion, norms)
        assets["preview_gaussians"] = len(preview)
        spz = destination / SPZ_ASSET
        try:
            convert_splats(source, spz, "--spz-version", "3")
            with gzip.open(spz, "rb") as compressed:
                magic, version, count = struct.unpack("<4sII", compressed.read(12))
            if (magic, version, count) != (b"NGSP", 3, len(vertices)):
                raise ValueError("SPZ header does not match the original PLY")
        except (OSError, EOFError, struct.error, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
            print(f"Optional SPZ export unavailable: {error}", flush=True)
            spz.unlink(missing_ok=True)
        else:
            assets["spz_bytes"] = spz.stat().st_size

    assets.update(build_ar_asset(source, destination, focal_px, size, spherical))
    fit = visible
    if spherical:
        forward = visible & (xyz[:, 2] > .03) & (np.abs(xyz[:, 0]) < xyz[:, 2]) & (np.abs(xyz[:, 1]) < xyz[:, 2])
        if forward.sum() > 128:
            fit = forward
    bounds = np.percentile(xyz[fit], [8, 92], axis=0)
    center = np.median(xyz[fit], axis=0)
    if not np.isfinite(bounds).all() or np.max(bounds[1] - bounds[0]) < 1e-6:
        raise ValueError("Degenerate Gaussian bounds")
    return {
        "gaussians": len(vertices), "model_gaussians": model_count,
        "effective_gaussians": int(effective.sum()), "target_gaussians": target,
        "mobile_gaussians": len(indexes), "invalid_gaussians": invalid_count,
        "original_bytes": source.stat().st_size, "mobile_bytes": mobile_bytes,
        "detail_gaussians": len(detail_indexes), "detail_bytes": detail_bytes,
        **assets,
        "bounds": [full.min(axis=0).tolist(), full.max(axis=0).tolist()],
        "display_bounds": bounds.tolist(), "center": center.tolist(),
        "coordinates": "OpenCV RDF; rotate pi about X for Three.js RUB",
        "quaternion": "wxyz", "color": "sRGB SH DC", "opacity": "logit", "scale": "natural log",
        "sh_degree": int(np.sqrt(1 + sum(name.startswith("f_rest_") for name in vertices.dtype.names)/3) - 1),
    }


def normalize_marble(source, destination, semantics):
    scale = float(semantics["metric_scale_factor"])
    ground = float(semantics["ground_plane_offset"])
    if not np.isfinite([scale, ground]).all() or scale <= 0:
        raise ValueError("Invalid Marble metric transform")
    vertices = PlyData.read(source)["vertex"].data.copy()
    for field in POSITION:
        vertices[field] *= scale
    vertices["y"] -= ground
    for field in SCALE:
        vertices[field] += np.log(scale)
    PlyData([PlyElement.describe(vertices, "vertex")], byte_order="<").write(destination)
