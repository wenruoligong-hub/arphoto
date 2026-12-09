"""How far photo AR may walk into a single-photo scene before it shows holes.

A single photo only holds the surfaces its camera saw. Walking straight in along the photo's axis keeps
every visible point inside the photo's view, but it uncovers what nearer things hid: sky behind the
ceiling, the room behind a column, the ground behind a window sill. This measures, for camera depths
along the axis, which share of the photo's view (inset from its fading edge band) no Gaussian covers,
counting the disocclusion fill layer too, and returns the deepest depth before that share first grows
past HOLE_LIMIT.
"""
import argparse
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np

# Columns of the coverage grid across the photo's view; rows follow its aspect.
GRID = 64
# Share of the view, inside its edge band, allowed to stay uncovered.
HOLE_LIMIT = .006
INSET = .88
# Depths tried, in near depths, and the step between them.
FIRST, LAST, STEP = .1, 2.4, .1
# Splats count over twice their largest standard deviation; at most this many grid cells wide.
FOOTPRINT, MAX_CELLS = 2, 8
VERSION = 2


def hole_share(xyz, sigma, depth, near, focal_px, size):
    """Share of grid cells no splat covers, seen from the photo's axis at `depth`."""
    width, height = size
    hx, hy = width / 2 / focal_px * INSET, height / 2 / focal_px * INSET
    rows = max(8, round(GRID * hy / hx))
    ahead = xyz[:, 2] - depth
    keep = ahead > .05 * near
    ahead = ahead[keep]
    cx = (xyz[keep, 0] / ahead / hx * .5 + .5) * GRID
    cy = (xyz[keep, 1] / ahead / hy * .5 + .5) * rows
    radius = np.minimum(MAX_CELLS, FOOTPRINT * sigma[keep] / ahead / hx * .5 * GRID)
    covered = np.zeros((rows, GRID), bool)
    for low, high in ((0, .5), (.5, 1.5), (1.5, 3), (3, MAX_CELLS + 1)):
        pick = (radius >= low) & (radius < high)
        reach = 0 if low == 0 else int(np.ceil(high))
        px, py = cx[pick], cy[pick]
        for dx in range(-reach, reach + 1):
            for dy in range(-reach, reach + 1):
                if dx * dx + dy * dy > reach * reach:
                    continue
                ix = np.floor(px + dx).astype(np.int32)
                iy = np.floor(py + dy).astype(np.int32)
                inside = (ix >= 0) & (ix < GRID) & (iy >= 0) & (iy < rows)
                covered[iy[inside], ix[inside]] = True
    return 1 - covered.mean()


def walk_depth(xyz, sigma, near, focal_px, size):
    """Deepest camera depth (scene units) along the photo axis before holes open; 0 when they open at once."""
    if near <= 0 or not len(xyz):
        return None
    best = 0.0
    for share in np.arange(FIRST, LAST + 1e-6, STEP):
        if hole_share(xyz, sigma, share * near, near, focal_px, size) > HOLE_LIMIT:
            break
        best = share * near
    return best


def scene_points(directory: Path, metadata: dict):
    """Gaussians drawn in photo AR (opaque enough to hide what is behind) plus the disocclusion fill."""
    from .assets import read_gaussians
    from .roam import support_points
    vertices, xyz, scale, _, _, logits, valid = read_gaussians(directory / "original.ply")
    alpha = 1 / (1 + np.exp(-logits))
    opaque = valid & (alpha > .25)
    points, sigma = [xyz[opaque]], [np.exp(scale[opaque]).max(axis=1)]
    if metadata.get("roam_gaussians"):
        size = tuple(metadata["image_size"])
        fill = support_points(xyz, valid & (logits >= -.6), directory / "photo.jpg", metadata["focal_px"], size, vertices.dtype)
        if len(fill):
            points.append(np.column_stack([fill["x"], fill["y"], fill["z"]]))
            sigma.append(np.exp(np.maximum(fill["scale_0"], fill["scale_1"])))
    return np.concatenate(points), np.concatenate(sigma)


def measure(directory: Path, metadata: dict):
    generation = metadata.get("generation") or {}
    if generation.get("engine", "sharp") != "sharp" or generation.get("projection", "perspective") == "panorama":
        return {}
    xyz, sigma = scene_points(directory, metadata)
    near = float(metadata["display_bounds"][0][2])
    depth = walk_depth(xyz, sigma, near, float(metadata["focal_px"]), tuple(metadata["image_size"]))
    return {"walk_depth": None if depth is None else round(float(depth), 4), "walk_version": VERSION}


def update_scene(directory: Path, force=False):
    path = directory / "metadata.json"
    metadata = json.loads(path.read_text())
    if not force and metadata.get("walk_version") == VERSION:
        return None
    values = measure(directory, metadata)
    if not values:
        return None
    with NamedTemporaryFile(dir=directory, mode="w", delete=False) as output:
        temporary = Path(output.name)
        json.dump({**metadata, **values}, output, indent=2, allow_nan=False)
        output.write("\n")
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return values


def main():
    import fcntl
    from .config import data_root
    from .jobs import JobStore
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("scenes", nargs="*", help="scene ids (default: all)")
    parser.add_argument("--force", action="store_true", help="measure again even if already measured")
    args = parser.parse_args()
    store = JobStore(data_root())
    with (store.logs / "inference.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        ids = args.scenes or [scene["id"] for scene in store.scenes()]
        for scene_id in ids:
            try:
                values = update_scene(store.outputs / scene_id, args.force)
            except (FileNotFoundError, KeyError, ValueError) as error:
                print(f"{scene_id}: {error}", flush=True)
                continue
            if values:
                print(json.dumps({"id": scene_id, **values}), flush=True)


if __name__ == "__main__":
    main()
