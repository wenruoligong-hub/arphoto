import numpy as np
from PIL import Image

from backend.app.assets import PROPERTIES
from backend.app.roam import background_donors, support_points


def test_background_extension_stays_behind_a_depth_edge():
    depth = np.full((48, 64), 6, dtype=np.float32)
    depth[:, :32] = 2
    yy, xx, distance = background_donors(depth)
    assert depth[yy[24, 31], xx[24, 31]] == 6
    assert distance[24, 31] == 1
    assert distance[24, 5] == distance[24, 45] == 0


def test_support_retains_foreground_and_uses_background_color_under_the_edge(tmp_path):
    width, height, focal = 64, 48, 55
    y, x = np.indices((height, width))
    depth = np.where(x < width // 2, 2., 6.)
    xyz = np.stack(((x + .5 - width / 2) * depth / focal,
                    (y + .5 - height / 2) * depth / focal, depth), axis=-1).reshape(-1, 3)
    dtype = [(name, '<f4') for name in PROPERTIES]
    photo = tmp_path / 'photo.png'
    rgb = np.where(x[..., None] < width // 2, [230, 40, 30], [20, 50, 220]).astype(np.uint8)
    Image.fromarray(rgb).save(photo)
    support = support_points(xyz, np.ones(len(xyz), dtype=bool), photo, focal, (width, height), dtype)
    u = support['x'] * focal / support['z'] + width / 2
    just_inside = (u > 30) & (u < 32)
    front = support[just_inside & (support['z'] < 3)]
    back = support[just_inside & (support['z'] > 5)]
    assert len(front) and len(back)
    assert np.all(front['z'] > 2)
    assert np.all(back['f_dc_2'] > back['f_dc_0'])
    assert np.isfinite(support['scale_2']).all()
