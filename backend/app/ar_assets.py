"""Build or rebuild the photo AR copy of existing scenes: python -m backend.app.ar_assets [--rebuild]"""
import json
import os
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

from .assets import build_ar_asset
from .config import AR_ASSET, data_root
from .jobs import JobStore


def main():
    store = JobStore(data_root())
    rebuild = "--rebuild" in sys.argv[1:]
    for scene in store.scenes():
        output = store.outputs / scene["id"]
        metadata = json.loads((output / "metadata.json").read_text())
        if (output / AR_ASSET).is_file() and not rebuild:
            continue
        spherical = (metadata.get("generation") or {}).get("engine") in ("unisharp", "flashworld", "marble")
        added = build_ar_asset(output / "original.ply", output, metadata["focal_px"], tuple(metadata["image_size"]), spherical)
        for key in ("ar_gaussians", "ar_bytes"):
            metadata.pop(key, None)
        metadata.update(added)
        with NamedTemporaryFile("w", dir=output, delete=False, suffix=".json") as file:
            file.write(json.dumps(metadata, indent=2, allow_nan=False) + "\n")
        os.replace(file.name, output / "metadata.json")
        print(scene["title"], metadata["gaussians"], "->", added.get("ar_gaussians", "full scene"), flush=True)


if __name__ == "__main__":
    main()
