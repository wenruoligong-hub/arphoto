"""Generation options shared by the API, queue and CLI."""
from datetime import datetime, timezone
from functools import lru_cache
import os
from time import monotonic
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, model_validator

from .config import PIPELINE_VERSION, checkpoint

CUDA_CONTRACT = "spatial-gaussian-v1"
BUDGETS = (1_000_000, 2_000_000, 4_000_000, 8_000_000)
MARBLE_END = datetime(2027, 1, 8, tzinfo=timezone.utc)
ENGINE_NAMES = {"sharp": "Apple SHARP", "unisharp": "Insta360 UniSHARP",
                "flashworld": "FlashWorld", "marble": "World Labs Marble"}
PROJECTIONS = {"sharp": ("perspective",), "unisharp": ("perspective", "wide", "panorama"),
               "flashworld": ("perspective",), "marble": ("perspective", "panorama")}


class EngineUnavailable(ValueError):
    pass


def worker_url():
    value = os.environ.get("SPATIAL_CUDA_URL", "").rstrip("/")
    try:
        parts = urlsplit(value)
        if parts.scheme == "https" and parts.hostname and not any(
                (parts.username, parts.password, parts.fragment, parts.query)):
            return value
    except ValueError:
        pass
    return None


def unavailable(engine, check_local=True):
    if engine == "sharp":
        if check_local and not checkpoint().is_file():
            return "Mac 上缺少 Apple SHARP 权重，请运行 scripts/bootstrap.sh。"
    elif engine == "marble":
        if datetime.now(timezone.utc) >= MARBLE_END:
            return "World Labs 已停止 Marble API 服务。"
        if not os.environ.get("SPATIAL_MARBLE_KEY"):
            return "Mac 尚未配置 Marble API 密钥。"
    elif not worker_url() or not os.environ.get("SPATIAL_CUDA_TOKEN"):
        return "Mac 尚未配置 HTTPS CUDA 服务和访问令牌。"
    return None


class Generation(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    engine: Literal["sharp", "unisharp", "flashworld", "marble"] = "sharp"
    projection: Literal["perspective", "wide", "panorama"] = "perspective"
    profile: Literal["native", "patch"] = "native"
    budget: Literal[1_000_000, 2_000_000, 4_000_000, 8_000_000] | None = None
    fov: float | None = None
    remote_consent: bool = False

    @model_validator(mode="after")
    def compatible(self):
        if self.projection not in PROJECTIONS[self.engine]:
            raise ValueError("所选模型不支持该照片投影类型。")
        if self.profile == "patch" and (self.engine != "sharp" or self.budget is None):
            raise ValueError("分块细化需要 Apple SHARP 和明确的点数上限。")
        if self.fov is not None and (self.projection == "panorama" or not 15 <= self.fov <= 165):
            raise ValueError("横向视角须在 15° 到 165° 之间，且仅用于透视或广角图。")
        if self.fov is not None and self.engine == "marble":
            raise ValueError("该模型自行估计相机内参。")
        return self

    @property
    def legacy(self):
        return self == Generation()

    @property
    def pipeline(self):
        return PIPELINE_VERSION if self.legacy else "spatial-gaussian-v2:" + self.engine

    def require_available(self, check_local=True):
        if self.engine != "sharp" and not self.remote_consent:
            raise EngineUnavailable("请先确认将选中的照片发送至远程推理服务。")
        if cause := unavailable(self.engine, check_local):
            raise EngineUnavailable(cause)


@lru_cache(maxsize=1)
def reachable_cuda(url, token, _time_window):
    import httpx

    try:
        response = httpx.get(f"{url}/v1/engines", headers={"Authorization": "Bearer " + token},
                             timeout=2, trust_env=False)
        response.raise_for_status()
        envelope = response.json()
        if envelope.get("contract") == CUDA_CONTRACT:
            return frozenset(envelope["engines"])
    except (httpx.HTTPError, TypeError, ValueError, KeyError, AttributeError):
        pass
    return frozenset()


def capabilities():
    engines = []
    for engine, name in ENGINE_NAMES.items():
        cause = unavailable(engine)
        if cause is None and engine in ("unisharp", "flashworld"):
            active = reachable_cuda(worker_url(), os.environ["SPATIAL_CUDA_TOKEN"], int(monotonic() // 20))
            if engine not in active:
                cause = "CUDA 服务无法连接，或该模型未就绪。"
        engines.append({"id": engine, "label": name, "remote": engine != "sharp",
                        "available": cause is None, "reason": cause, "projections": PROJECTIONS[engine]})
    return engines
