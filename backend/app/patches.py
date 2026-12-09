"""Refine observed pinhole surfaces with overlapping SHARP predictions."""
import numpy as np
import torch
from scipy.ndimage import maximum_filter, minimum_filter, distance_transform_edt, map_coordinates

from sharp.utils.gaussians import apply_transform
from sharp.utils.color_space import sRGB2linearRGB

GRID = 768


def projected(points, focal, center):
    return points[:, :2] / np.maximum(points[:, 2:3], 1e-6) * focal + center


def global_depth(model, focal, size):
    points = model.mean_vectors[0].numpy()
    alpha = model.opacities[0].numpy()
    uv = projected(points, focal, size / 2) * (GRID / size)
    valid = (alpha >= .20) & (points[:, 2] > 0) & np.isfinite(points).all(axis=1)
    valid &= (uv >= 0).all(axis=1) & (uv < GRID).all(axis=1)
    xy = uv[valid].astype(np.int32)
    depth = np.full((GRID, GRID), np.inf, dtype=np.float32)
    np.minimum.at(depth, (xy[:, 1], xy[:, 0]), points[valid, 2])
    missing = ~np.isfinite(depth)
    if missing.all():
        return None
    distance, nearest = distance_transform_edt(missing, return_indices=True)
    depth[missing] = depth[tuple(nearest[:, missing])]
    log_depth = np.log(depth)
    # Leave occlusion boundaries and unsupported rays to the whole-image prediction.
    stable = (distance <= 2) & ((maximum_filter(log_depth, 5) - minimum_filter(log_depth, 5)) < .10)
    return log_depth, stable


def crop_regions(width, height, divisions):
    crop_width = min(width, round(width * 1.24 / divisions))
    crop_height = min(height, round(height * 1.24 / divisions))
    for top in np.linspace(0, height - crop_height, divisions, dtype=int):
        for left in np.linspace(0, width - crop_width, divisions, dtype=int):
            yield left, top, crop_width, crop_height


def select_patch(patch, focal, region, size, reference, image, fine_grid):
    left, top, width, height = region
    offset = np.array([left + width / 2, top + height / 2], dtype=np.float32)
    points = patch.mean_vectors[0].numpy()
    alpha = patch.opacities[0].numpy()
    pixels = projected(points, focal, offset)
    bounded = np.isfinite(pixels).all(axis=1) & (points[:, 2] > 0) & (alpha > .24)
    bounded &= ((pixels >= (left, top)) & (pixels < (left + width, top + height))).all(axis=1)
    rows = np.flatnonzero(bounded)
    uv = pixels[rows] / size
    xy = (uv * GRID).astype(np.int32).clip(0, GRID - 1)
    log_depth, stable = reference
    valid = stable[xy[:, 1], xy[:, 0]]
    rows, uv, xy = rows[valid], uv[valid], xy[valid]
    if len(rows) < 512:
        return None
    log_ratio = log_depth[xy[:, 1], xy[:, 0]] - np.log(points[rows, 2])
    # Fit to the nearer crop layer per ray so the rear layer cannot bias scale.
    near = np.full(GRID * GRID, -np.inf, dtype=np.float32)
    np.maximum.at(near, xy[:, 1] * GRID + xy[:, 0], log_ratio)
    scale = float(np.median(near[np.isfinite(near)]))
    error = np.abs(log_ratio - scale)
    if abs(scale) > 1 or np.quantile(error, .35) > .12:
        return None
    margins = pixels[rows] - (left, top)
    edges = np.minimum(margins, (width, height) - margins) / (width, height)
    feather = np.clip(edges.min(axis=1) / .09, 0, 1)
    keep = (error < .075) & (feather > .2)
    rows, uv, error, feather = rows[keep], uv[keep], error[keep], feather[keep]
    if not len(rows):
        return None
    fine = (uv * fine_grid).astype(np.int32).clip(0, fine_grid - 1)
    keys = fine[:, 1] * fine_grid + fine[:, 0]
    confidence = (1 - error / .075) * feather * alpha[rows]
    transform = torch.eye(3, 4)
    transform[:2, 2] = torch.from_numpy((offset - size / 2) / focal)
    transform *= np.exp(scale)
    picked = type(patch)(*(field[:, rows] for field in patch))
    corrected = apply_transform(picked, transform)
    # Sample the real source texture at each predicted center. This avoids importing
    # independent crop lighting and JPEG-scale boundaries into the global scene.
    sample_locations = (uv[:, ::-1] * size[::-1] - .5).T
    rgb = np.column_stack([map_coordinates(image[:, :, i], sample_locations, order=1,
                                           mode="nearest", output=np.float32) for i in range(3)]) / 255
    source_color = sRGB2linearRGB(torch.from_numpy(rgb))
    blend = torch.from_numpy((.29 * feather * (1 - error / .075)).astype(np.float32))
    corrected = corrected._replace(colors=torch.lerp(corrected.colors, source_color, .86),
                                   opacities=corrected.opacities * blend)
    return corrected, keys, confidence, float(np.exp(scale))


def refine(model, image, focal, infer, budget):
    base_count = model.mean_vectors.shape[1]
    stats = {"attempted": 0, "accepted": 0, "added": 0, "scale_factors": []}
    height, width = image.shape[:2]
    if min(width, height) < GRID or max(width, height) < 1200 or budget <= base_count:
        stats["reason"] = "photo below patch threshold or budget at base capacity"
        return model, stats
    size = np.array([width, height], dtype=np.float32)
    reference = global_depth(model, focal, size)
    if reference is None:
        stats["reason"] = "no supported global depth"
        return model, stats
    subdivisions = 2
    if budget >= 8_000_000 and min(width, height) >= 2700:
        subdivisions = 4
    elif budget >= 4_000_000 and min(width, height) >= 1800:
        subdivisions = 3
    fine_grid = GRID * subdivisions
    patches, keys, confidence = [], [], []
    for region in crop_regions(width, height, subdivisions):
        left, top, w, h = region
        stats["attempted"] += 1
        prediction = infer(image[top:top+h, left:left+w], focal)
        selection = select_patch(prediction, focal, region, size, reference, image, fine_grid)
        if selection is not None:
            points, key, score, scale = selection
            patches.append(points)
            keys.append(key)
            confidence.append(score)
            stats["accepted"] += 1
            stats["scale_factors"].append(scale)
    if not patches:
        stats["reason"] = "no crop passed global depth agreement"
        return model, stats
    key = np.concatenate(keys)
    score = np.concatenate(confidence)
    order = np.lexsort((-score, key))
    unique = order[np.r_[True, key[order][1:] != key[order][:-1]]]
    limit = budget - base_count
    if len(unique) > limit:
        unique = unique[np.argpartition(score[unique], -limit)[-limit:]]
    unique.sort()
    details = [torch.cat(fields, dim=1)[:, unique] for fields in zip(*patches)]
    stats["added"] = len(unique)
    return type(model)(*(torch.cat((global_field, patch_field), dim=1)
                         for global_field, patch_field in zip(model, details))), stats
