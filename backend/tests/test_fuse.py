import numpy as np
import pytest

from backend.app import fuse
from backend.app.assets import POSITION, ROTATION, SCALE


def splats(count=64, seed=3):
    rng = np.random.default_rng(seed)
    names = (*POSITION, *SCALE, *ROTATION, "opacity", "f_dc_0", "f_dc_1", "f_dc_2")
    vertices = np.zeros(count, dtype=[(name, "<f4") for name in names])
    xyz = rng.normal(size=(count, 3)) * .5 + [0, 0, 3]
    q = rng.normal(size=(count, 4))
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    for index, name in enumerate(POSITION):
        vertices[name] = xyz[:, index]
    for index, name in enumerate(ROTATION):
        vertices[name] = q[:, index]
    for index, name in enumerate(SCALE):
        vertices[name] = rng.uniform(-5, -2, count)
    return vertices


def covariance(vertices):
    q = np.column_stack([vertices[name] for name in ROTATION]).astype(float)
    rotation = fuse.quaternion_matrix(q / np.linalg.norm(q, axis=1, keepdims=True))
    scales = np.exp(np.column_stack([vertices[name] for name in SCALE]).astype(float))
    return rotation @ (scales[:, :, None] ** 2 * np.swapaxes(rotation, 1, 2))


def test_quaternion_round_trip():
    q = np.column_stack([splats()[name] for name in ROTATION]).astype(float)
    back = fuse.matrix_quaternion(fuse.quaternion_matrix(q))
    np.testing.assert_allclose(np.abs(np.sum(back * q, axis=1)), 1, atol=1e-6)


def test_identity_alignment_keeps_gaussians():
    vertices = splats()
    out = fuse.transform_gaussians(vertices, np.eye(3), {"k": 1.0, "gamma": 1.0})
    for name in POSITION:
        np.testing.assert_allclose(out[name], vertices[name], atol=1e-5)
    np.testing.assert_allclose(covariance(out), covariance(vertices), atol=1e-8, rtol=1e-4)


def test_uniform_depth_scale_scales_positions_and_covariance():
    vertices = splats()
    out = fuse.transform_gaussians(vertices, np.eye(3), {"k": 2.0, "gamma": 1.0})
    for name in POSITION:
        np.testing.assert_allclose(out[name], 2 * vertices[name], rtol=1e-5)
    np.testing.assert_allclose(covariance(out), 4 * covariance(vertices), atol=1e-8, rtol=1e-4)


def test_power_warp_moves_points_along_their_camera_ray():
    vertices = splats()
    out = fuse.transform_gaussians(vertices, np.eye(3), {"k": 1.4, "gamma": 1.3})
    before = np.column_stack([vertices[name] for name in POSITION]).astype(float)
    after = np.column_stack([out[name] for name in POSITION]).astype(float)
    # Same pixel in the display photo, so the fused layer stays registered with SHARP.
    np.testing.assert_allclose(after[:, :2] / after[:, 2:], before[:, :2] / before[:, 2:], atol=1e-5)
    distance = np.linalg.norm(before, axis=1)
    inside = (distance > fuse.WARP_RANGE[0]) & (distance < fuse.WARP_RANGE[1])
    np.testing.assert_allclose(np.linalg.norm(after, axis=1)[inside], 1.4 * distance[inside] ** 1.3, rtol=1e-4)


def test_ray_map_matches_pixels_between_cameras():
    sharp = {"focal_px": 1200.0, "image_size": [1100, 1300]}
    multiview = {"focal_px": 1000.0, "principal_point": [420.0, 510.0]}
    photo = {"scale": 1.3, "x0": 3.0, "y0": 7.0}
    linear = fuse.ray_map(sharp, multiview, photo)
    point = np.array([.4, -.3, 2.5])
    u = photo["scale"] * (1000 * point[0] / point[2] + 420) + 3
    mapped = linear @ point
    assert mapped[2] == pytest.approx(point[2])
    assert 1200 * mapped[0] / mapped[2] + 550 == pytest.approx(u)
