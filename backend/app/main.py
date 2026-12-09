import asyncio
from contextlib import asynccontextmanager, suppress
from hashlib import sha256
import hmac
import mimetypes
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
from tempfile import NamedTemporaryFile
from typing import Annotated
from uuid import UUID

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, StringConstraints, ValidationError
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect

from .config import ASSET_TYPES, OPTIONAL_ASSET_TYPES, ROOT, checkpoint, data_root, request_limit, upload_limit
from .engines import BUDGETS, EngineUnavailable, Generation, capabilities as engine_capabilities
from .images import InvalidImage, check_image
from .jobs import JobStore

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/octet-stream", ".task")
DIST = ROOT / "frontend/dist"
COOKIE = "spatial_session"


class Pairing(BaseModel):
    code: Annotated[str, StringConstraints(min_length=16, max_length=128)]


class BodyTooLarge(MultiPartException):
    def __init__(self):
        super().__init__("请求大小超过限制。")


async def bounded_body(request: Request, limit: int):
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise BodyTooLarge()
        yield chunk


def create_app(root=None, start_worker=True):
    root = root or data_root()
    allowed_hosts = set(os.environ.get("SPATIAL_HOSTS", "localhost,127.0.0.1,testserver").split(","))
    configured_token = os.environ.get("SPATIAL_PAIR_CODE")
    token = configured_token or secrets.token_urlsafe(24)
    session = hmac.digest(token.encode(), b"spatial-photo-browser-session", "sha256").hex()
    store = JobStore(root)

    @asynccontextmanager
    async def lifespan(_app):
        if not start_worker:
            yield
            return
        with store.service_lock():
            worker = asyncio.create_task(store.run())
            try:
                yield
            finally:
                worker.cancel()
                with suppress(asyncio.CancelledError):
                    await worker

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store = store

    @app.middleware("http")
    async def local_only(request, call_next):
        if (request.url.hostname or "") not in allowed_hosts:
            return JSONResponse({"detail": "无效的主机名。"}, 400)
        path = request.url.path
        origin = request.headers.get("origin")
        if ((origin and origin != str(request.base_url).rstrip("/"))
                or request.headers.get("sec-fetch-site") == "cross-site"):
            return JSONResponse({"detail": "请求来源与本服务不一致。"}, 403)
        if path.startswith("/api/") and path not in ("/api/health", "/api/session"):
            authorized = hmac.compare_digest(request.cookies.get(COOKIE, "").encode(), session.encode())
            if not authorized:
                return JSONResponse({"detail": "请使用 Mac 提供的二维码或访问码配对。"}, 401)
        if request.method == "POST":
            limit = request_limit() if path == "/api/jobs" else 4096
            length = request.headers.get("content-length")
            if length is not None and (not length.isascii() or not length.isdecimal() or int(length) > limit):
                return JSONResponse({"detail": "请求大小超过限制。"}, 413)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Permissions-Policy"] = "camera=(self), microphone=(), geolocation=()"
        if path.startswith("/api/") and "/asset/" not in path:
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(BodyTooLarge)
    async def body_too_large(_request, _error):
        return JSONResponse({"detail": "请求大小超过限制。"}, 413)

    @app.post("/api/session")
    async def pair(request: Request, response: Response):
        try:
            raw = b"".join([chunk async for chunk in bounded_body(request, 4096)])
            body = Pairing.model_validate_json(raw)
        except BodyTooLarge:
            raise
        except ValueError as error:
            raise HTTPException(422, "配对请求格式无效。") from error
        if not hmac.compare_digest(body.code.encode(), token.encode()):
            raise HTTPException(403, "配对码无效。")
        response.set_cookie(COOKIE, session, secure=True, httponly=True,
                            samesite="strict", max_age=60 * 60 * 24 * 30)
        return {"paired": True}

    @app.get("/api/health")
    def health():
        return {"status": "ok", "service": "spatial-photo"}

    @app.get("/api/capabilities")
    def capabilities():
        return {
            "formats": ["jpg", "jpeg", "png", "webp", "heic", "heif"],
            "max_upload_bytes": upload_limit(), "single_job": True,
            "model": "Apple SHARP", "checkpoint_available": checkpoint().is_file(),
            "engines": engine_capabilities(), "budgets": BUDGETS, "asset_formats": ["ply", "spz"],
            "tracking": ["aruco", "orb-planar-experimental", "photo-transfer"], "asset_format": "compressed-ply",
        }

    @app.get("/api/diagnostics")
    def diagnostics(request: Request):
        probe = root / "cache/host.json"
        import json
        host = json.loads(probe.read_text()) if probe.is_file() else {}
        return {**capabilities(), "https": request.url.scheme == "https",
                "architecture": platform.machine(), "python": platform.python_version(),
                "free_bytes": shutil.disk_usage(root).free, "host": host}

    @app.post("/api/jobs", status_code=202)
    async def create_job(request: Request):
        if not request.headers.get("content-type", "").lower().startswith("multipart/form-data;"):
            raise HTTPException(415, "请使用 multipart/form-data 上传照片。")
        temp_path = None

        try:
            parser = MultiPartParser(request.headers, bounded_body(request, request_limit()),
                                     max_files=1, max_fields=2, max_part_size=512)
            form = await parser.parse()
            try:
                photo = form.get("photo")
                if not isinstance(photo, UploadFile):
                    raise HTTPException(422, "缺少 photo 文件。")
                generation = Generation.model_validate_json(form.get("generation", "{}"))
                generation.require_available(check_local=False)
                filename = (photo.filename or "照片").replace("\\", "/").split("/")[-1]
                title = re.sub(r"[\x00-\x1f\x7f]", "", filename)
                title = (Path(title).stem or "照片")[:90]
                digest = sha256()
                size = 0
                with NamedTemporaryFile(dir=store.incoming, delete=False) as temp:
                    temp_path = Path(temp.name)
                    while block := await photo.read(1024 * 1024):
                        size += len(block)
                        if size > upload_limit():
                            raise BodyTooLarge
                        digest.update(block)
                        temp.write(block)
                await run_in_threadpool(check_image, temp_path)
                job, cached = store.submit(temp_path, digest.hexdigest(), title, generation=generation)
                return {**job, "cached": cached}
            finally:
                await form.close()
        except BodyTooLarge:
            raise
        except MultiPartException as error:
            raise HTTPException(400, "照片表单格式无效。") from error
        except EngineUnavailable as error:
            raise HTTPException(409, str(error)) from error
        except ValidationError as error:
            raise HTTPException(422, "生成选项无效，请检查模型、投影类型、视角和点数上限。") from error
        except InvalidImage as error:
            raise HTTPException(422, str(error)) from error
        except OverflowError as error:
            raise HTTPException(429, str(error)) from error
        except ClientDisconnect as error:
            raise HTTPException(400, "上传连接已断开。") from error
        finally:
            if temp_path:
                temp_path.unlink(missing_ok=True)

    def require_job(job_id: UUID):
        job = store.get(job_id.hex)
        if not job:
            raise HTTPException(404, "找不到任务。")
        return job

    def require_scene(job_id: UUID):
        job = require_job(job_id)
        if job["stage"] != "completed" or not store.complete_assets(job_id.hex):
            raise HTTPException(404, "场景资产不可用。")
        return job

    def manifest(job_id: str):
        names = (*ASSET_TYPES, *(name for name in OPTIONAL_ASSET_TYPES
                                 if (store.outputs / job_id / name).is_file()))
        return {name: f"/api/scenes/{job_id}/asset/{name}" for name in names}

    def scene_info(job):
        return {**job, "assets": manifest(job["id"]), "metadata": store.metadata(job["id"])}

    @app.post("/api/performance", status_code=204)
    async def performance(request: Request):
        # AR frame statistics from a paired phone, kept on the Mac to tune rendering. No camera data.
        import json
        try:
            raw = b"".join([chunk async for chunk in bounded_body(request, 4096)])
            report = json.loads(raw)
            if not isinstance(report, dict):
                raise ValueError
        except BodyTooLarge:
            raise
        except ValueError as error:
            raise HTTPException(422, "性能数据格式无效。") from error
        report["received"] = __import__("datetime").datetime.now().isoformat(timespec="seconds")
        log = ROOT / "logs" / "ar-performance.jsonl"
        log.parent.mkdir(exist_ok=True)
        with log.open("a") as file:
            file.write(json.dumps(report, ensure_ascii=False)[:4000] + "\n")
        return Response(status_code=204)

    @app.get("/api/jobs")
    def pending():
        return store.pending()

    @app.get("/api/jobs/{job_id}")
    def job_status(job_id: UUID):
        return require_job(job_id)

    @app.delete("/api/jobs/{job_id}")
    async def cancel_job(job_id: UUID):
        require_job(job_id)
        if not store.cancel(job_id.hex):
            raise HTTPException(409, "任务已经结束。")
        return require_job(job_id)

    @app.get("/api/jobs/{job_id}/assets")
    def job_assets(job_id: UUID):
        return manifest(require_scene(job_id)["id"])

    @app.get("/api/scenes")
    def scenes():
        return [scene_info(job) for job in store.scenes()]

    @app.get("/api/scenes/{job_id}")
    def scene(job_id: UUID):
        return scene_info(require_scene(job_id))

    @app.delete("/api/scenes/{job_id}", status_code=204)
    def delete_scene(job_id: UUID):
        require_scene(job_id)
        if not store.delete(job_id.hex):
            raise HTTPException(409, "内置示例保留在本机。")
        return Response(status_code=204)

    @app.get("/api/scenes/{job_id}/asset/{name}")
    def asset(job_id: UUID, name: str, request: Request):
        require_scene(job_id)
        media_type = ASSET_TYPES.get(name) or OPTIONAL_ASSET_TYPES.get(name)
        path = store.outputs / job_id.hex / name
        if not media_type or not path.is_file():
            raise HTTPException(404, "未知资产。")
        # Revalidated rather than refetched: an unchanged model answers 304 and the phone reuses its copy.
        stat = path.stat()
        etag = '"%x-%x"' % (stat.st_mtime_ns, stat.st_size)
        headers = {"Cache-Control": "private, no-cache", "ETag": etag}
        if etag in request.headers.get("if-none-match", ""):
            return Response(status_code=304, headers=headers)
        return FileResponse(path, media_type=media_type, headers=headers)

    @app.get("/", include_in_schema=False)
    @app.get("/diagnostics", include_in_schema=False)
    @app.get("/marker", include_in_schema=False)
    @app.get("/display", include_in_schema=False)
    def index():
        if not (DIST / "index.html").is_file():
            raise HTTPException(503, "请先构建前端。")
        return FileResponse(DIST / "index.html", headers={"Cache-Control": "no-cache"})

    for directory in ("assets", "models", "wasm", "markers", "demo"):
        app.mount(f"/{directory}", StaticFiles(directory=DIST / directory, check_dir=False))
    return app
