import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHECKPOINT_NAME = "sharp_2572gikvuh.pt"
SHARP_REVISION = "aed6527499ef91cba3b54c18d49a870f25947190"
PIPELINE_VERSION = f"sharp:{SHARP_REVISION}:mobile-v1"
DETAIL_ASSET = "detail.compressed.ply"
PREVIEW_ASSET = "preview.compressed.ply"
SPZ_ASSET = "original.spz"
ROAM_ASSET = "roam-v1.compressed.ply"
# Lighter copy of large scenes, used only for photo AR on the phone.
AR_ASSET = "ar.compressed.ply"
AR_BUDGET = 1_200_000
AR_THRESHOLD = 1_350_000
ASSET_TYPES = {
    "original.ply": "application/octet-stream",
    "mobile.compressed.ply": "application/octet-stream",
    "thumbnail.webp": "image/webp",
    "photo.jpg": "image/jpeg",
    "metadata.json": "application/json",
}
OPTIONAL_ASSET_TYPES = {name: "application/octet-stream" for name in (DETAIL_ASSET, ROAM_ASSET, PREVIEW_ASSET, SPZ_ASSET, AR_ASSET)}


def data_root():
    return Path(os.environ.get("SPATIAL_DATA", ROOT / "data")).resolve()


def checkpoint():
    return Path(os.environ.get("SPATIAL_CHECKPOINT", ROOT / "data/cache" / CHECKPOINT_NAME))


def upload_limit():
    """Per photo."""
    return int(os.environ.get("SPATIAL_UPLOAD_MB", "30")) * 1024 * 1024



def request_limit():
    return upload_limit() + 128 * 1024
