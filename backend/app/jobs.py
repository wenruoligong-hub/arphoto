import asyncio
from contextlib import contextmanager, suppress
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
from uuid import uuid4

from .config import ASSET_TYPES, ROOT, data_root
from .engines import Generation

TERMINAL = {"completed", "failed", "cancelled", "deleted"}
ACTIVE = ("preprocessing", "loading", "inference", "exporting", "optimizing")
STAGES = {"queued", *ACTIVE, *TERMINAL}


def now():
    return datetime.now(timezone.utc).isoformat()


def remove_upload(path: Path):
    """Clean up single-photo uploads and directories left by older jobs."""
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path, ignore_errors=True)
    else:
        path.unlink(missing_ok=True)


class JobStore:
    def __init__(self, root: Path):
        self.root = root
        self.incoming = root / "incoming"
        self.uploads = root / "uploads"
        self.outputs = root / "outputs"
        self.logs = root / "jobs"
        for directory in (self.incoming, self.uploads, self.outputs, self.logs):
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.database = self.logs / "jobs.sqlite"
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""
                CREATE TABLE IF NOT EXISTS jobs (
                  id TEXT PRIMARY KEY, content_key TEXT NOT NULL, title TEXT NOT NULL,
                  stage TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL,
                  demo INTEGER NOT NULL, device TEXT, error TEXT
                )
            """)
            db.execute("BEGIN IMMEDIATE")
            if "generation" not in {column["name"] for column in db.execute("PRAGMA table_info(jobs)")}:
                db.execute("ALTER TABLE jobs ADD COLUMN generation TEXT NOT NULL DEFAULT '{}'")
            db.execute("CREATE INDEX IF NOT EXISTS content_idx ON jobs (content_key, stage)")
        self.wake = asyncio.Event()
        self.child = None
        self.current_id = None

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.database)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def submit(self, path: Path, digest: str, title: str, demo=False, generation=None):
        generation = generation or Generation()
        content_key = f"{digest}:{generation.pipeline}:{os.environ.get('SPATIAL_DEVICE', 'auto')}"
        if not generation.legacy:
            content_key += ":" + generation.model_dump_json(exclude={"remote_consent"})
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            cached = db.execute("""
                SELECT * FROM jobs WHERE content_key=? AND stage NOT IN
                ('failed', 'cancelled', 'deleted') ORDER BY created DESC LIMIT 1
            """, (content_key,)).fetchone()
            if cached and (cached["stage"] != "completed" or self.complete_assets(cached["id"])):
                if demo and not cached["demo"]:
                    db.execute("UPDATE jobs SET demo=1,title=? WHERE id=?", (title, cached["id"]))
                return self.get(cached["id"], db), True
            if cached:
                db.execute("UPDATE jobs SET stage='failed',error=? WHERE id=?",
                           ("结果文件不完整，可以重新上传。", cached["id"]))
            if db.execute("SELECT count(*) FROM jobs WHERE stage='queued'").fetchone()[0] >= 12:
                raise OverflowError("队列已满，请稍后再试。")
            job_id = uuid4().hex
            target = self.uploads / job_id
            path.replace(target)
            try:
                time = now()
                db.execute(
                    """INSERT INTO jobs (id,content_key,title,stage,created,updated,demo,generation)
                       VALUES (?,?,?,?,?,?,?,?)""",
                    (job_id, content_key, title, "queued", time, time, int(demo), generation.model_dump_json()),
                )
                db.commit()
            except Exception:
                remove_upload(target)
                raise
        self.wake.set()
        return self.get(job_id), False

    def complete_assets(self, job_id):
        return all((self.outputs / job_id / name).is_file() for name in ASSET_TYPES)

    def get(self, job_id, db=None):
        if db is None:
            with self.connect() as db:
                return self.get(job_id, db)
        row = db.execute("SELECT * FROM jobs WHERE id=? AND stage != 'deleted'", (job_id,)).fetchone()
        if row:
            result = {key: row[key] for key in ("id", "title", "stage", "created", "updated", "device", "error")}
            result["demo"] = bool(row["demo"])
            generation = json.loads(row["generation"])
            if generation.get("engine") == "multiview":
                generation.pop("remote_consent", None)
                result["generation"] = generation
            else:
                result["generation"] = Generation.model_validate(generation).model_dump(exclude={"remote_consent"})
            return result
        return None

    def scenes(self):
        with self.connect() as db:
            ids = db.execute("SELECT id FROM jobs WHERE stage='completed' ORDER BY demo DESC, created DESC")
            return [self.get(row["id"], db) for row in ids if self.complete_assets(row["id"])]

    def pending(self):
        with self.connect() as db:
            rows = db.execute("SELECT id FROM jobs WHERE stage IN ('queued', 'preprocessing', 'loading', 'inference', 'exporting', 'optimizing') ORDER BY created DESC")
            return [self.get(row["id"], db) for row in rows]

    def next_job(self):
        with self.connect() as db:
            row = db.execute("SELECT id FROM jobs WHERE stage='queued' ORDER BY created LIMIT 1").fetchone()
            return row["id"] if row else None

    def update(self, job_id, stage, device=None, error=None):
        if stage not in STAGES:
            raise ValueError(stage)
        with self.connect() as db:
            return db.execute("""
                UPDATE jobs SET stage=?,updated=?,device=coalesce(?,device),error=?
                WHERE id=? AND stage NOT IN ('completed','failed','cancelled','deleted')
            """, (stage, now(), device, error, job_id)).rowcount == 1

    def cancel(self, job_id):
        changed = self.update(job_id, "cancelled")
        if changed:
            if self.current_id == job_id and self.child:
                with suppress(ProcessLookupError):
                    self.child.terminate()
            elif self.current_id != job_id:
                remove_upload(self.uploads / job_id)
        return changed

    def delete(self, job_id):
        with self.connect() as db:
            changed = db.execute("""
                UPDATE jobs SET stage='deleted',updated=?
                WHERE id=? AND stage='completed' AND demo=0
            """, (now(), job_id)).rowcount
        if changed:
            shutil.rmtree(self.outputs / job_id, ignore_errors=True)
            remove_upload(self.uploads / job_id)
            (self.logs / f"{job_id}.log").unlink(missing_ok=True)
        return bool(changed)

    def metadata(self, job_id):
        return json.loads((self.outputs / job_id / "metadata.json").read_text())

    async def run(self):
        while True:
            self.wake.clear()
            while job_id := self.next_job():
                if self.update(job_id, "preprocessing"):
                    try:
                        await self.reconstruct(job_id)
                    except Exception as error:
                        self.update(job_id, "failed", error="推理任务异常，请查看 Mac 日志。")
                        with (self.logs / f"{job_id}.log").open("a") as log:
                            print(repr(error), file=log)
            await self.wake.wait()

    async def reconstruct(self, job_id):
        partial = self.outputs / f".{job_id}.partial"
        output = self.outputs / job_id
        source = self.uploads / job_id
        self.current_id = job_id
        try:
            if not (self.get(job_id) or {}).get("stage") == "preprocessing":
                return
            with self.connect() as db:
                options = db.execute("SELECT generation FROM jobs WHERE id=?", (job_id,)).fetchone()["generation"]
            if json.loads(options).get("engine") == "multiview":
                self.update(job_id, "failed", error="此版本只接受单张照片，请重新选择照片。")
                return
            self.child = await asyncio.create_subprocess_exec(
                sys.executable, "-u", "-m", "backend.app.reconstruct", str(source), str(partial),
                "--device", os.environ.get("SPATIAL_DEVICE", "auto"), "--generation", options,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, cwd=ROOT,
                env={**os.environ, "SPATIAL_DATA": str(self.root), "PYTORCH_ENABLE_MPS_FALLBACK": "1"},
            )
            if (self.get(job_id) or {}).get("stage") == "cancelled":
                with suppress(ProcessLookupError):
                    self.child.terminate()
            public_error = None
            with (self.logs / f"{job_id}.log").open("wb") as log:
                async with asyncio.timeout(900):
                    async for line in self.child.stdout:
                        log.write(line)
                        log.flush()
                        if line.startswith(b"SPATIAL "):
                            event = json.loads(line[8:])
                            if event["stage"] in ACTIVE:
                                self.update(job_id, event["stage"], event.get("device"))
                            elif event["stage"] == "failed":
                                public_error = event.get("error")
                    code = await self.child.wait()
            if code == 0 and all((partial / name).is_file() for name in ASSET_TYPES):
                partial.replace(output)
                if not self.update(job_id, "completed"):
                    shutil.rmtree(output, ignore_errors=True)
            elif (self.get(job_id) or {}).get("stage") != "cancelled":
                self.update(job_id, "failed", error=public_error or "重建没有完成。可重新上传，或在 Mac 查看该任务日志。")
        finally:
            if self.child and self.child.returncode is None:
                with suppress(ProcessLookupError):
                    self.child.kill()
                await self.child.wait()
            self.child = self.current_id = None
            shutil.rmtree(partial, ignore_errors=True)
            # Only the stripped, normalized photo survives successful processing.
            remove_upload(source)

    @contextmanager
    def service_lock(self):
        with (self.logs / "worker.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.connect() as db:
                db.execute("""
                   UPDATE jobs SET stage='failed',updated=?,error=?
                   WHERE stage IN ('preprocessing','loading','inference','exporting','optimizing')
                """, (now(), "服务中断，请重新上传。"))
            for partial in self.outputs.glob(".*.partial"):
                shutil.rmtree(partial, ignore_errors=True)
            with self.connect() as db:
                for row in db.execute("SELECT id FROM jobs WHERE stage IN ('failed','cancelled','deleted','completed')"):
                    remove_upload(self.uploads / row["id"])
            yield


def queue_demo():
    from hashlib import sha256
    from tempfile import NamedTemporaryFile

    root = data_root()
    store = JobStore(root)
    source = ROOT / "data/cache/demo.jpg"
    content = source.read_bytes()
    with NamedTemporaryFile(dir=store.incoming, delete=False) as file:
        file.write(content)
    path = Path(file.name)
    try:
        return store.submit(path, sha256(content).hexdigest(), "山间静水", demo=True)
    finally:
        path.unlink(missing_ok=True)
