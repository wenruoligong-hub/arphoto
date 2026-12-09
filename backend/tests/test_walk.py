import numpy as np
from backend.app.walk import hole_share, walk_depth
FOCAL, SIZE = 100.0, (160, 90)
def wall(depth, width, height, step):
    """A grid of splats on a plane facing the camera, covering `width` x `height` around the axis."""
    xs, ys = np.meshgrid(np.arange(-width, width, step), np.arange(-height, height, step))
    return np.column_stack([xs.ravel(), ys.ravel(), np.full(xs.size, depth)])
def test_open_view_stays_covered_until_the_limit():
    # A far backdrop seen whole from the photo's camera: walking in never uncovers anything.
    backdrop = wall(40.0, 40, 24, .4)
    sigma = np.full(len(backdrop), .4)
    assert hole_share(backdrop, sigma, 0, 4.0, FOCAL, SIZE) == 0
    assert walk_depth(backdrop, sigma, 4.0, FOCAL, SIZE) is not None
    assert walk_depth(backdrop, sigma, 4.0, FOCAL, SIZE) >= 2.3 * 4.0
def test_walk_stops_before_the_region_a_near_wall_hid():
    near = 4.0
    # A near wall with a window in the middle; behind it only what the photo saw through the window.
    front = wall(near, 8, 5, .05)
    front = front[(np.abs(front[:, 0]) > 1.2) | (np.abs(front[:, 1]) > .8)]
    seen = wall(40.0, 12, 8, .4)
    xyz = np.concatenate([front, seen])
    sigma = np.concatenate([np.full(len(front), .05), np.full(len(seen), .4)])
    assert hole_share(xyz, sigma, 0, near, FOCAL, SIZE) < .006
    depth = walk_depth(xyz, sigma, near, FOCAL, SIZE)
    assert depth is not None and depth < .5 * near
    assert hole_share(xyz, sigma, 1.5 * near, near, FOCAL, SIZE) > .006
