"""Fuse a multi-view scene under a SHARP scene of the same display photo.

SHARP stays the primary layer, so the original view keeps its detail. The multi-view Gaussians are
aligned to SHARP's camera frame and published as the scene's support layer, which the photo AR draws
underneath and which shows wherever SHARP is empty after moving or turning.

Both scenes are expressed in the display photo's camera frame with the camera at the origin, so the
alignment is (1) a linear map that matches the two pinhole cameras on the photo, found by registering
the two published photos, and (2) a radial depth warp from the origin, fitted between the two front
surfaces, because SHARP's monocular depth and the SfM depth differ by more than one scale.

Usage: python -m backend.app.fuse SHARP_SCENE_ID MULTIVIEW_SCENE_ID [--title TITLE]
"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
from uuid import uuid4

import numpy as np
from PIL import Image
from plyfile import PlyData

from .assets import POSITION, ROTATION, SCALE, write_compressed
from .config import ASSET_TYPES, OPTIONAL_ASSET_TYPES, ROAM_ASSET, data_root

FUSION_VERSION = "fusion-v1"
CELL = 8
# Depth range of the fitted warp; outside it the warp continues as a uniform scale.
WARP_RANGE = (1.0, 6.5)


class FusionError(ValueError):
    pass


def load_scene(root: Path, scene_id: str):
    path = root / "outputs" / scene_id
    metadata = json.loads((path / "metadata.json").read_text())
    return path, metadata


def register_photos(sharp_photo: Path, multiview_photo: Path):
    """Find the scale and offset placing the multi-view photo's pixels in the SHARP photo."""
    target_image = Image.open(sharp_photo).convert("L")
    source = Image.open(multiview_photo).convert("L")
    width, height = target_image.size
    shrink = 4
    target = np.asarray(target_image.resize((width // shrink, height // shrink))).astype(float)

    def error(scale, x0, y0):
        warped = source.transform((width // shrink, height // shrink), Image.Transform.AFFINE,
                                  (shrink / scale, 0, -x0 / scale, 0, shrink / scale, -y0 / scale),
                                  Image.Resampling.BILINEAR)
        values = np.asarray(warped).astype(float)
        mask = values > 0
        return ((values - target)[mask] ** 2).mean() if mask.mean() > .7 else np.inf

    fit = min(width / source.width, height / source.height)
    best = (np.inf, fit, 0., 0.)
    # Coarse search, then refine around the best match.
    for scales, step, radius in ((np.linspace(fit * .9, fit * 1.12, 56), 4., 40.), (None, 1., 4.)):
        _, scale0, x00, y00 = best
        scales = scales if scales is not None else np.linspace(scale0 - .004, scale0 + .004, 9)
        for scale in scales:
            cx0 = (width - source.width * scale) / 2 if step > 1 else x00
            cy0 = (height - source.height * scale) / 2 if step > 1 else y00
            for dx in np.arange(-radius, radius + step / 2, step):
                for dy in np.arange(-radius, radius + step / 2, step):
                    value = error(scale, cx0 + dx, cy0 + dy)
                    if value < best[0]:
                        best = (value, scale, cx0 + dx, cy0 + dy)
    mse, scale, x0, y0 = best
    psnr = 10 * np.log10(255 ** 2 / mse)
    if psnr < 24:
        raise FusionError(f"两个场景的展示照片不一致（PSNR {psnr:.1f} dB），不能融合。")
    return {"scale": float(scale), "x0": float(x0), "y0": float(y0), "psnr_db": float(psnr)}


def ray_map(sharp_meta, multiview_meta, photo_map):
    """Linear map that sends a multi-view point to the SHARP point on the same photo pixel, at equal depth."""
    fs = sharp_meta["focal_px"]
    width, height = sharp_meta["image_size"]
    cxs, cys = sharp_meta.get("principal_point", (width / 2, height / 2))
    fm = multiview_meta["focal_px"]
    cxm, cym = multiview_meta["principal_point"]
    a, x0, y0 = photo_map["scale"], photo_map["x0"], photo_map["y0"]
    lateral = a * fm / fs
    return np.array([[lateral, 0, (a * cxm + x0 - cxs) / fs],
                     [0, lateral, (a * cym + y0 - cys) / fs],
                     [0, 0, 1.]])


def front_surface(u, v, z, keep, shape, quantile, minimum):
    columns, rows = shape
    gx, gy = np.floor(u / CELL).astype(int), np.floor(v / CELL).astype(int)
    keep = keep & (gx >= 0) & (gy >= 0) & (gx < columns) & (gy < rows) & (z > 0)
    key, depth = gy[keep] * columns + gx[keep], z[keep]
    order = np.lexsort((depth, key))
    key, depth = key[order], depth[order]
    starts = np.r_[0, np.flatnonzero(np.diff(key)) + 1]
    counts = np.diff(np.r_[starts, len(key)])
    out = np.full(columns * rows, np.nan)
    good = counts >= minimum
    out[key[starts[good]]] = depth[(starts + (counts * quantile).astype(int))[good]]
    return out


def fit_depth(sharp_xyz, sharp_alpha, sharp_meta, mapped_xyz, multiview_alpha):
    """Robust power law d_sharp = k * d_multiview ** gamma between the two front surfaces, d = distance to the camera."""
    fs = sharp_meta["focal_px"]
    width, height = sharp_meta["image_size"]
    shape = (width // CELL, height // CELL)

    def project(xyz):
        # Measure distance from the shared camera centre, the quantity the radial warp rescales.
        z = np.maximum(xyz[:, 2], 1e-6)
        distance = np.where(xyz[:, 2] > 0, np.linalg.norm(xyz, axis=1), 0)
        return fs * xyz[:, 0] / z + width / 2, fs * xyz[:, 1] / z + height / 2, distance

    sharp = front_surface(*project(sharp_xyz), sharp_alpha > .5, shape, .1, 1)
    multiview = front_surface(*project(mapped_xyz), multiview_alpha > .5, shape, .25, 3)
    both = np.isfinite(sharp) & np.isfinite(multiview)
    if both.sum() < 200:
        raise FusionError("两个场景在展示照片中重叠的表面太少，无法对齐深度。")
    x, y = np.log(multiview[both]), np.log(sharp[both])
    weights = np.ones_like(x)
    for _ in range(30):
        root = np.sqrt(weights)
        gamma, offset = np.linalg.lstsq(np.column_stack([x, np.ones_like(x)]) * root[:, None], y * root, rcond=None)[0]
        residual = y - (gamma * x + offset)
        sigma = 1.4826 * np.median(np.abs(residual))
        weights = 1 / np.maximum(1, np.abs(residual) / (1.5 * sigma))
    inliers = np.abs(residual) < 2.5 * sigma
    if not .4 < gamma < 2.5:
        raise FusionError("深度对齐结果异常，不能融合。")
    return {"k": float(np.exp(offset)), "gamma": float(gamma), "cells": int(both.sum()),
            "inlier_ratio": float(inliers.mean()), "median_log_residual": float(np.median(np.abs(residual)))}


def warp_factor(distance, depth):
    """Per-point radial scale and its derivative; constant outside the fitted depth range."""
    low, high = WARP_RANGE
    clipped = np.clip(distance, low, high)
    factor = depth["k"] * clipped ** (depth["gamma"] - 1)
    inside = (distance > low) & (distance < high)
    derivative = np.where(inside, depth["k"] * (depth["gamma"] - 1) * clipped ** (depth["gamma"] - 2), 0)
    return factor, derivative


def quaternion_matrix(q):
    w, x, y, z = q.T
    return np.stack([
        np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], -1),
        np.stack([2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], -1),
        np.stack([2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)], -1),
    ], 1)


def matrix_quaternion(m):
    """Rotation matrices to unit WXYZ quaternions, robust on every branch."""
    trace = m[:, 0, 0] + m[:, 1, 1] + m[:, 2, 2]
    q = np.empty((len(m), 4))
    cases = np.argmax(np.column_stack([trace, m[:, 0, 0], m[:, 1, 1], m[:, 2, 2]]), axis=1)
    for case in range(4):
        sel = cases == case
        r = m[sel]
        if case == 0:
            s = np.sqrt(1 + trace[sel]) * 2
            q[sel] = np.column_stack([s / 4, (r[:, 2, 1] - r[:, 1, 2]) / s, (r[:, 0, 2] - r[:, 2, 0]) / s, (r[:, 1, 0] - r[:, 0, 1]) / s])
        else:
            i = case - 1
            j, k = (i + 1) % 3, (i + 2) % 3
            s = np.sqrt(np.maximum(1 + r[:, i, i] - r[:, j, j] - r[:, k, k], 1e-12)) * 2
            values = np.empty((sel.sum(), 4))
            values[:, 0] = (r[:, k, j] - r[:, j, k]) / s
            values[:, 1 + i] = s / 4
            values[:, 1 + j] = (r[:, j, i] + r[:, i, j]) / s
            values[:, 1 + k] = (r[:, k, i] + r[:, i, k]) / s
            q[sel] = values
    return q / np.linalg.norm(q, axis=1, keepdims=True)


def transform_gaussians(vertices, linear, depth):
    """Apply the ray map and the radial depth warp to positions and covariances."""
    out = vertices.copy()
    xyz = np.column_stack([vertices[name] for name in POSITION]).astype(np.float64) @ linear.T
    distance = np.maximum(np.linalg.norm(xyz, axis=1), 1e-6)
    factor, derivative = warp_factor(distance, depth)
    # Jacobian of p -> p * f(|p|): f I + f'(|p|)/|p| p p^T, applied after the linear map.
    jacobian = factor[:, None, None] * np.eye(3) + (derivative / distance)[:, None, None] * xyz[:, :, None] * xyz[:, None, :]
    jacobian = jacobian @ linear
    rotation = quaternion_matrix(np.column_stack([vertices[name] for name in ROTATION]).astype(np.float64)
                                 / np.linalg.norm(np.column_stack([vertices[name] for name in ROTATION]), axis=1, keepdims=True))
    scales = np.exp(np.column_stack([vertices[name] for name in SCALE]).astype(np.float64))
    covariance = rotation @ (scales[:, :, None] ** 2 * np.swapaxes(rotation, 1, 2))
    covariance = jacobian @ covariance @ np.swapaxes(jacobian, 1, 2)
    values, vectors = np.linalg.eigh(covariance)
    vectors[np.linalg.det(vectors) < 0, :, 0] *= -1
    xyz *= factor[:, None]
    for index, name in enumerate(POSITION):
        out[name] = xyz[:, index]
    for index, name in enumerate(SCALE):
        out[name] = .5 * np.log(np.maximum(values[:, index], 1e-18))
    for index, name in enumerate(ROTATION):
        out[name] = matrix_quaternion(vectors)[:, index]
    return out


def gaussians(path: Path):
    vertices = PlyData.read(path)["vertex"].data
    xyz = np.column_stack([vertices[name] for name in POSITION]).astype(np.float64)
    alpha = 1 / (1 + np.exp(-np.clip(vertices["opacity"], -20, 20)))
    return vertices, xyz, alpha


def fuse(root: Path, sharp_id: str, multiview_id: str, title=None):
    from .jobs import JobStore

    sharp_path, sharp_meta = load_scene(root, sharp_id)
    multiview_path, multiview_meta = load_scene(root, multiview_id)
    if multiview_meta.get("generation", {}).get("engine") != "multiview":
        raise FusionError("第二个场景必须是多角度照片训练的结果。")
    if (sharp_meta.get("generation") or {}).get("engine", "sharp") != "sharp":
        raise FusionError("第一个场景必须是 Apple SHARP 的结果。")
    store = JobStore(root)
    key = f"{FUSION_VERSION}:{sharp_id}:{multiview_id}"
    with store.connect() as db:
        sharp_job = db.execute("SELECT title, generation FROM jobs WHERE id=?", (sharp_id,)).fetchone()
        existing = db.execute("SELECT id FROM jobs WHERE content_key=? AND stage='completed'", (key,)).fetchone()
    if existing and store.complete_assets(existing["id"]):
        return existing["id"], json.loads((store.outputs / existing["id"] / "metadata.json").read_text())["fusion"]

    photo_map = register_photos(sharp_path / "photo.jpg", multiview_path / "photo.jpg")
    linear = ray_map(sharp_meta, multiview_meta, photo_map)
    _, sharp_xyz, sharp_alpha = gaussians(sharp_path / "original.ply")
    vertices, multiview_xyz, multiview_alpha = gaussians(multiview_path / "original.ply")
    depth = fit_depth(sharp_xyz, sharp_alpha, sharp_meta, multiview_xyz @ linear.T, multiview_alpha)
    support = transform_gaussians(vertices, linear, depth)
    finite = np.isfinite(np.column_stack([support[name] for name in (*POSITION, *SCALE, *ROTATION)])).all(axis=1)
    keep = np.flatnonzero(finite & (np.linalg.norm(np.column_stack([support[n] for n in POSITION]), axis=1) < 4000))

    scene_id = uuid4().hex
    partial = store.outputs / f".{scene_id}.partial"
    partial.mkdir()
    try:
        for name in (*ASSET_TYPES, *OPTIONAL_ASSET_TYPES):
            source = sharp_path / name
            if source.is_file() and name not in (ROAM_ASSET, "metadata.json"):
                # Scene assets are immutable once published, so hard links share them without copies.
                os.link(source, partial / name)
        quaternion = np.column_stack([support[name] for name in ROTATION])
        byte_count = write_compressed(partial / ROAM_ASSET, support, keep, support["opacity"], quaternion,
                                      np.linalg.norm(quaternion, axis=1))
        fusion = {"version": FUSION_VERSION, "sharp_scene": sharp_id, "multiview_scene": multiview_id,
                  "photo_registration": photo_map, "depth": depth, "ray_map": linear.tolist(),
                  "support_gaussians": int(len(keep))}
        metadata = {**{k: v for k, v in sharp_meta.items() if k != "roam_padding"}, "roam_gaussians": int(len(keep)), "roam_bytes": byte_count,
                    "fusion": fusion}
        (partial / "metadata.json").write_text(json.dumps(metadata, indent=2, allow_nan=False) + "\n")
        partial.replace(store.outputs / scene_id)
    except BaseException:
        shutil.rmtree(partial, ignore_errors=True)
        raise
    now = datetime.now(timezone.utc).isoformat()
    with store.connect() as db:
        db.execute("""INSERT INTO jobs (id,content_key,title,stage,created,updated,demo,device,generation)
                      VALUES (?,?,?,?,?,?,?,?,?)""",
                   (scene_id, key, (title or f"{sharp_job['title']} · 多视角融合")[:90], "completed", now, now, 0,
                    "mac-cpu", sharp_job["generation"]))
    return scene_id, fusion


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("sharp")
    parser.add_argument("multiview")
    parser.add_argument("--title")
    args = parser.parse_args()
    scene_id, fusion = fuse(data_root(), args.sharp, args.multiview, args.title)
    print(json.dumps({"scene": scene_id, **fusion}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
