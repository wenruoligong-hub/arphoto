import json
from pathlib import Path
import platform
import sys

import torch

data = {
    "computer": platform.machine(), "macos": platform.mac_ver()[0],
    "python": sys.version.split()[0], "torch": torch.__version__,
    "mps_built": torch.backends.mps.is_built(),
    "mps_available": torch.backends.mps.is_available(),
}
if data["mps_available"]:
    data["mps_smoke"] = float(torch.arange(3, device="mps").square().sum().cpu()) == 5
Path("data/cache/host.json").write_text(json.dumps(data, indent=2) + "\n")
print(json.dumps(data))
