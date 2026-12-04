"""Publish full-detail and roaming assets for existing local scenes."""
import argparse
import fcntl
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

from .assets import build_detail_asset, build_roam_asset
from .config import DETAIL_ASSET, ROAM_ASSET, data_root
from .jobs import JobStore


def upgrade_scene(directory: Path):
    metadata = directory / "metadata.json"
    detail = directory / DETAIL_ASSET
    previous = json.loads(metadata.read_text())
    source = directory / "original.ply"
    values = {}
    if not (previous.get("detail_gaussians", 0) > 0 and detail.is_file()
            and detail.stat().st_size == previous.get("detail_bytes")):
        values.update(build_detail_asset(source, directory))
    roam = directory / ROAM_ASSET
    if not (previous.get("roam_gaussians", 0) > 0 and roam.is_file()
            and roam.stat().st_size == previous.get("roam_bytes")):
        values.update(build_roam_asset(source, directory, previous["focal_px"], tuple(previous["image_size"])))
    if not values:
        return None

    with NamedTemporaryFile(dir=directory, mode="w", delete=False) as output:
        path = Path(output.name)
        json.dump({**previous, **values}, output, indent=2, allow_nan=False)
        output.write("\n")
    try:
        path.replace(metadata)
    finally:
        path.unlink(missing_ok=True)
    return values


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()
    store = JobStore(data_root())
    failed = 0
    with (store.logs / "inference.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for scene in store.scenes():
            scene_id = scene["id"]
            try:
                values = upgrade_scene(store.outputs / scene_id)
                if values and not args.quiet:
                    print(json.dumps({"id": scene_id, **values}), flush=True)
            except FileNotFoundError:
                if store.get(scene_id):  # The user may have deleted a scene mid-upgrade.
                    print(f"{scene_id} was missing a required file.", flush=True)
                    failed += 1
            except (RuntimeError, ValueError) as error:
                print(f"{scene_id}: {error}", flush=True)
                failed += 1
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
