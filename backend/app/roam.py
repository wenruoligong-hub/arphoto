"""Build a lightweight depth-backed layer for disocclusions in photo AR."""
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt, median_filter


def background_donors(depth):
    """Extend visible background under nearby foreground along depth edges."""
    height, width = depth.shape
    donors_y, donors_x = np.indices(depth.shape)
    donors_y = donors_y.copy()
    donors_x = donors_x.copy()
    distance = np.zeros(depth.shape, dtype=np.float32)
    radius = max(4, round(min(height, width) * .115))
    directions = ((0, 1), (1, 0), (0, -1), (-1, 0), (1, 1), (-1, 1), (1, -1), (-1, -1))
    for step in range(1, radius + 1):
        for dy, dx in directions:
            dy, dx = dy * step, dx * step
            y, x = max(0, -dy), max(0, -dx)
            sy, sx = max(0, dy), max(0, dx)
            rows, cols = height - abs(dy), width - abs(dx)
            dst = np.s_[y:y + rows, x:x + cols]
            src = np.s_[sy:sy + rows, sx:sx + cols]
            far = depth[src]
            gap = far > depth[dst] * 1.22
            score = np.hypot(dx, dy)
            # Prefer the nearest genuine background surface over a distant surface of a different depth.
            choose = gap & ((distance[dst] == 0) | (score < distance[dst]))
            if choose.any():
                yy, xx = np.nonzero(choose)
                donors_y[yy + y, xx + x] = yy + sy
                donors_x[yy + y, xx + x] = xx + sx
                distance[yy + y, xx + x] = score
    return donors_y, donors_x, distance


def support_points(xyz, visible, photo: Path, focal_px: float, size: tuple[int, int], dtype):
    width, height = size
    factor = min(240 / max(width, height), 1)
    cols, rows = max(8, round(width * factor)), max(8, round(height * factor))
    points = xyz[visible]
    if len(points) < 100 or not 0 < focal_px < 1e7:
        return np.empty(0, dtype=dtype)
    projected = points[:, :2] / points[:, 2:3] * focal_px / np.array(size) + .5
    inside = (projected >= 0).all(axis=1) & (projected < 1).all(axis=1)
    tiles = (projected[inside] * [cols, rows]).astype(np.int32)
    depth = np.full((rows, cols), np.inf, dtype=np.float32)
    np.minimum.at(depth, (tiles[:, 1], tiles[:, 0]), points[inside, 2])
    known = np.isfinite(depth)
    if known.mean() < .30:
        return np.empty(0, dtype=dtype)
    gap_distance, nearest = distance_transform_edt(~known, return_indices=True)
    depth = median_filter(depth[tuple(nearest)], size=3, mode="nearest")

    with Image.open(photo) as image:
        color = np.asarray(image.convert("RGB").resize((cols, rows), Image.Resampling.LANCZOS), dtype=np.float32) / 255
    near_y, near_x, gap = background_donors(depth)
    scatter = gap > 0
    yy, xx = np.indices(depth.shape)

    # Preserve observed detail on the original splats. This layer sits just behind them.
    margin = max(2, round(min(cols, rows) * .06))
    padded_depth = np.pad(depth, margin, mode="edge")
    padded_color = np.pad(color, ((margin, margin), (margin, margin), (0, 0)), mode="edge")
    py, px = np.indices(padded_depth.shape)
    px, py = px - margin, py - margin
    edge = np.maximum.reduce([-px, -py, px - cols + 1, py - rows + 1, np.zeros_like(px)])
    usable = np.pad(gap_distance < 9, margin, mode="edge")
    depth_values = np.concatenate((padded_depth[usable] * 1.045, depth[near_y[scatter], near_x[scatter]] * 1.023))
    gx = np.concatenate((px[usable], xx[scatter]))
    gy = np.concatenate((py[usable], yy[scatter]))
    rgb = np.concatenate((padded_color[usable], color[near_y[scatter], near_x[scatter]]))
    alpha = np.concatenate((.84 - .54 * (edge[usable] / margin) ** 1.7,
                            .88 - .30 * np.clip(gap[scatter] / (min(rows, cols) * .16), 0, 1)))
    sigma_x = depth_values * width / (cols * focal_px) * .70
    sigma_y = depth_values * height / (rows * focal_px) * .70

    result = np.zeros(len(depth_values), dtype=dtype)
    result["x"] = ((gx + .5) / cols - .5) * width * depth_values / focal_px
    result["y"] = ((gy + .5) / rows - .5) * height * depth_values / focal_px
    result["z"] = depth_values
    for channel in range(3):
        result[f"f_dc_{channel}"] = (rgb[:, channel] - .5) / .28209479177387814
    result["opacity"] = np.log(alpha / (1 - alpha))
    result["scale_0"] = np.log(np.maximum(1e-6, sigma_x))
    result["scale_1"] = np.log(np.maximum(1e-6, sigma_y))
    result["scale_2"] = np.log(np.maximum(1e-6, np.minimum(sigma_x, sigma_y) * .48))
    result["rot_0"] = 1
    return result
