#!/usr/bin/env python3
"""
Lensa - web chat AI dengan foto, ditenagai OpenCode.

Backend ini hanya memakai Python standard library:
  * menjalankan `opencode serve` privat di 127.0.0.1,
  * meneruskan percakapan + foto ke API OpenCode,
  * menyajikan frontend statis di public/.

Tidak ada dependency pip.
"""

from __future__ import annotations

import argparse
import atexit
import base64
import binascii
import io
import json
import logging
import mimetypes
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP_NAME = "Lensa"
APP_VERSION = "1.0.0"

APP_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = APP_DIR / "public"
DATA_DIR = APP_DIR / "data"
DEFAULT_WORKSPACE = APP_DIR / "workspace"
LOG_PATH = DATA_DIR / "opencode.log"
PID_PATH = DATA_DIR / "opencode.pid"

MAX_IMAGES = 4
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_BODY_BYTES = 96 * 1024 * 1024
MAX_TEXT_CHARS = 50_000
MAX_TITLE_CHARS = 120
MEDIA_CACHE_BYTES = 64 * 1024 * 1024

ALLOWED_IMAGE_MIME = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}

WORKSPACE = DEFAULT_WORKSPACE
DEFAULT_MODEL = ""
OC = None  # type: OpenCodeServer
MODEL_CACHE = {"at": 0.0, "models": []}

log = logging.getLogger("lensa")


# ---------------------------------------------------------------------------
# Util
# ---------------------------------------------------------------------------


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def now_ms() -> int:
    return int(time.time() * 1000)


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def local_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except OSError:
        try:
            return socket.gethostbyname(socket.gethostname())
        except OSError:
            return ""


def safe_json(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def extract_error(payload, fallback: str = "") -> str:
    if isinstance(payload, dict):
        for key in ("message", "error"):
            value = payload.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
            if isinstance(value, dict):
                inner = extract_error(value, "")
                if inner:
                    return inner
        tag = payload.get("_tag")
        if isinstance(tag, str) and tag.strip():
            return tag.strip()
    if isinstance(payload, str) and payload.strip():
        return payload.strip()[:500]
    return fallback or "Terjadi kesalahan pada OpenCode."


def quote(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def valid_session_id(session_id: str) -> bool:
    return bool(re.fullmatch(r"ses_[A-Za-z0-9_-]{1,80}", session_id or ""))


def valid_message_id(message_id: str) -> bool:
    return bool(re.fullmatch(r"msg_[A-Za-z0-9_-]{1,80}", message_id or ""))


def real_dir(path) -> str:
    try:
        return os.path.realpath(str(path))
    except OSError:
        return str(path)


def is_web_session(session: dict) -> bool:
    directory = (session.get("location") or {}).get("directory")
    return bool(directory) and real_dir(directory) == real_dir(WORKSPACE)


def sanitize_filename(name: str, fallback: str) -> str:
    name = os.path.basename(str(name or "")).strip()
    name = re.sub(r"[\x00-\x1f\x7f<>:\"/\\|?*]", "-", name)
    name = name.strip(" .-")
    if not name:
        name = fallback
    return name[:100]


def detect_image_mime(raw: bytes) -> str:
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw.startswith(b"GIF87a") or raw.startswith(b"GIF89a"):
        return "image/gif"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return ""


def compact_json(value, limit: int = 700) -> str:
    try:
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        text = str(value)
    if len(text) > limit:
        text = text[:limit] + "..."
    return text


# ---------------------------------------------------------------------------
# OpenCode server privat
# ---------------------------------------------------------------------------


class OpenCodeServer:
    def __init__(self, workspace: Path, port: int = 0):
        self.workspace = workspace
        self.requested_port = int(port or 0)
        self.port = 0
        self.password = ""
        self.proc = None
        self._reader = None
        self._ready = threading.Event()
        self._lock = threading.RLock()
        self._log_fh = None
        self.last_error = ""

    @property
    def ready(self) -> bool:
        return bool(
            self.proc is not None
            and self.proc.poll() is None
            and self.password
        )

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _log_line(self, text: str) -> None:
        if self._log_fh is not None:
            try:
                self._log_fh.write(text.encode("utf-8", "replace"))
            except OSError:
                pass

    def _read_output(self, proc) -> None:
        try:
            for line in proc.stdout:
                self._log_line(line)
                match = re.search(r"server password\s+(\S+)", line)
                if match and not self.password:
                    self.password = match.group(1)
                    self._ready.set()
        except (ValueError, OSError):
            pass
        finally:
            self._ready.set()

    def ensure_started(self) -> None:
        with self._lock:
            if self.ready:
                return
            self._start_locked()

    def _start_locked(self) -> None:
        self._stop_locked()
        self.workspace.mkdir(parents=True, exist_ok=True)
        DATA_DIR.mkdir(parents=True, exist_ok=True)

        binary = os.environ.get("OPENCODE_BIN") or shutil.which("opencode")
        if not binary:
            self.last_error = (
                "Perintah 'opencode' tidak ditemukan. Pasang OpenCode lebih dulu "
                "atau set OPENCODE_BIN."
            )
            raise RuntimeError(self.last_error)

        self.port = self.requested_port or find_free_port()
        self.password = ""
        self._ready.clear()
        self.last_error = ""

        self._log_fh = open(LOG_PATH, "ab", buffering=0)
        self._log_line(
            "\n===== %s mulai (port %s, cwd %s) =====\n"
            % (time.strftime("%Y-%m-%d %H:%M:%S"), self.port, self.workspace)
        )

        env = os.environ.copy()
        env.setdefault("OPENCODE_LOG_LEVEL", "warn")
        cmd = [
            binary,
            "serve",
            "--hostname",
            "127.0.0.1",
            "--port",
            str(self.port),
        ]
        try:
            self.proc = subprocess.Popen(
                cmd,
                cwd=str(self.workspace),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                env=env,
            )
        except OSError as exc:
            self.last_error = f"Gagal menjalankan OpenCode: {exc}"
            self._log_line(self.last_error + "\n")
            raise RuntimeError(self.last_error)

        self._reader = threading.Thread(
            target=self._read_output, args=(self.proc,), daemon=True
        )
        self._reader.start()

        if not self._ready.wait(60):
            self.last_error = "OpenCode terlalu lama mulai (60 detik)."
            self._stop_locked()
            raise RuntimeError(self.last_error)

        if not self.password or self.proc.poll() is not None:
            self.last_error = (
                "OpenCode gagal mulai. Lihat data/opencode.log untuk detail."
            )
            self._stop_locked()
            raise RuntimeError(self.last_error)

        try:
            PID_PATH.write_text(str(self.proc.pid), encoding="utf-8")
        except OSError:
            pass
        log.info("OpenCode privat siap di %s (pid %s)", self.base_url, self.proc.pid)

    def _stop_locked(self) -> None:
        proc = self.proc
        self.proc = None
        self.password = ""
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=6)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        reader = self._reader
        self._reader = None
        if reader is not None and reader.is_alive() and reader is not threading.current_thread():
            reader.join(timeout=2)
        if self._log_fh is not None:
            try:
                self._log_fh.close()
            except OSError:
                pass
            self._log_fh = None
        try:
            if PID_PATH.exists():
                PID_PATH.unlink()
        except OSError:
            pass

    def stop(self) -> None:
        with self._lock:
            self._stop_locked()

    def request(self, method: str, path: str, body=None, timeout: int = 90):
        """Return (status, payload). Raise RuntimeError on connection failure."""
        last_error = None
        for attempt in range(2):
            self.ensure_started()
            headers = {
                "Authorization": "Basic "
                + base64.b64encode(
                    ("opencode:" + self.password).encode("utf-8")
                ).decode("ascii"),
                "Accept": "application/json",
            }
            data = None
            if body is not None:
                data = safe_json(body).encode("utf-8")
                headers["Content-Type"] = "application/json"
            req = urllib.request.Request(
                self.base_url + path, data=data, headers=headers, method=method
            )
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    raw = resp.read()
                    payload = json.loads(raw) if raw else None
                    return resp.status, payload
            except urllib.error.HTTPError as exc:
                raw = exc.read()
                try:
                    payload = json.loads(raw) if raw else None
                except (ValueError, UnicodeDecodeError):
                    payload = {"message": raw.decode("utf-8", "replace")[:800]}
                return exc.code, payload
            except (urllib.error.URLError, OSError, ValueError) as exc:
                last_error = exc
                self.last_error = str(exc)
                if attempt == 0:
                    time.sleep(0.35)
                    continue
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                break
        raise RuntimeError(
            "Tidak bisa terhubung ke OpenCode (%s). Lihat data/opencode.log."
            % (last_error,)
        )

    def call(self, method: str, path: str, body=None, timeout: int = 90):
        status, payload = self.request(method, path, body=body, timeout=timeout)
        if status >= 400:
            message = extract_error(payload)
            if status == 409:
                message = "AI sedang sibuk. Tunggu sampai selesai atau hentikan dulu."
            raise ApiError(status, message)
        return payload


def cleanup_stale_server() -> None:
    """Bersihkan server privat yang tertinggal dari proses Lensa sebelumnya."""
    if not PID_PATH.exists():
        return
    try:
        pid = int(PID_PATH.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return
    if pid <= 1:
        return
    try:
        cmdline = Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\x00", b" ")
        cwd = os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        return
    text = cmdline.decode("utf-8", "replace")
    if "opencode" in text and "serve" in text and real_dir(cwd) == real_dir(WORKSPACE):
        try:
            os.kill(pid, signal.SIGTERM)
            log.info("Menghentikan server OpenCode lama (pid %s)", pid)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Helper OpenCode
# ---------------------------------------------------------------------------


def oc() -> OpenCodeServer:
    if OC is None:
        raise ApiError(503, "Backend OpenCode belum siap.")
    return OC


def oc_start() -> None:
    try:
        oc().ensure_started()
    except Exception as exc:  # noqa: BLE001
        raise ApiError(503, str(exc))


def model_ref_from_string(value: str):
    value = (value or "").strip()
    if not value:
        return None
    if "/" in value:
        provider, model_id = value.split("/", 1)
        return {"providerID": provider.strip(), "id": model_id.strip()}
    return {"providerID": "opencode", "id": value}


def fetch_models(force: bool = False):
    if not force and MODEL_CACHE["models"] and time.time() - MODEL_CACHE["at"] < 20:
        return MODEL_CACHE["models"]
    items = []
    # Snapshot model bisa belum siap tepat setelah server OpenCode baru naik.
    for attempt in range(15):
        payload = oc().call("GET", "/api/model", timeout=60)
        items = payload.get("data") if isinstance(payload, dict) else []
        if items:
            break
        time.sleep(0.8)
    models = []
    for item in items or []:
        if not item.get("enabled", True):
            continue
        if item.get("type") != "chat":
            continue
        if item.get("status") == "deprecated":
            continue
        caps = item.get("capabilities") or {}
        inputs = caps.get("input") or []
        models.append(
            {
                "id": item.get("id"),
                "providerID": item.get("providerID"),
                "name": item.get("name") or item.get("id"),
                "vision": "image" in inputs,
                "inputs": inputs,
                "status": item.get("status") or "active",
                "context": (item.get("limit") or {}).get("context"),
                "output": (item.get("limit") or {}).get("output"),
                "reasoning": bool(item.get("variants")),
            }
        )
    models = [m for m in models if m["id"] and m["providerID"]]
    models.sort(key=lambda m: (0 if m["vision"] else 1, m["name"].lower()))
    MODEL_CACHE["models"] = models
    MODEL_CACHE["at"] = time.time()
    return models


def choose_default_model(models):
    if not models:
        return None
    wanted = DEFAULT_MODEL or os.environ.get("LENSA_MODEL", "")
    if wanted:
        ref = model_ref_from_string(wanted)
        for m in models:
            if m["id"] == ref["id"] and m["providerID"] == ref["providerID"]:
                return m
    for m in models:
        if m["id"] == "deepseek-v4.1-flash-free" and m["providerID"] == "opencode":
            return m
    for m in models:
        if m["vision"]:
            return m
    return models[0]


def get_session(session_id: str) -> dict:
    if not valid_session_id(session_id):
        raise ApiError(404, "Percakapan tidak ditemukan.")
    try:
        payload = oc().call(
            "GET", f"/api/session/{quote(session_id)}", timeout=45
        )
    except ApiError as exc:
        if exc.status == 404:
            raise ApiError(404, "Percakapan tidak ditemukan.")
        raise
    session = payload.get("data") if isinstance(payload, dict) else None
    if not session:
        raise ApiError(404, "Percakapan tidak ditemukan.")
    if not is_web_session(session):
        raise ApiError(404, "Percakapan ini bukan milik Lensa.")
    return session


def active_ids() -> dict:
    try:
        payload = oc().call("GET", "/api/session/active", timeout=20)
        data = payload.get("data") if isinstance(payload, dict) else {}
        return data if isinstance(data, dict) else {}
    except (ApiError, RuntimeError):
        return {}


def session_busy(session: dict, active: dict) -> bool:
    sid = session.get("id")
    if active and sid in active:
        return True
    t = session.get("time") or {}
    busy = t.get("busy")
    idle = t.get("idle")
    if busy and (not idle or busy > idle):
        return True
    return False


def shape_session(session: dict, active: dict = None) -> dict:
    t = session.get("time") or {}
    model = session.get("model") or {}
    return {
        "id": session.get("id"),
        "title": (session.get("title") or "").strip(),
        "created": t.get("created"),
        "updated": max(t.get("updated") or 0, t.get("created") or 0),
        "busy": session_busy(session, active or {}),
        "model": {
            "providerID": model.get("providerID"),
            "id": model.get("id"),
        },
        "agent": session.get("agent"),
        "outcome": session.get("outcome"),
    }


def list_sessions() -> list:
    query = urllib.parse.urlencode(
        {
            "directory": str(WORKSPACE),
            "limit": "100",
            "order": "desc",
        }
    )
    payload = oc().call("GET", "/api/session?" + query, timeout=45)
    items = payload.get("data") if isinstance(payload, dict) else []
    active = active_ids()
    sessions = []
    for item in items or []:
        if item.get("parentID"):
            continue
        if not is_web_session(item):
            continue
        sessions.append(shape_session(item, active))
    sessions.sort(key=lambda s: s.get("updated") or 0, reverse=True)
    return sessions


def get_messages(session_id: str, only_type: str = "") -> list:
    path = f"/api/session/{quote(session_id)}/message"
    if only_type:
        path += "?type=" + urllib.parse.quote(only_type)
    payload = oc().call("GET", path, timeout=60)
    data = payload.get("data") if isinstance(payload, dict) else []
    # API mengembalikan pesan terbaru lebih dulu; Lensa butuh urutan kronologis.
    return sorted(
        data or [],
        key=lambda m: ((m.get("time") or {}).get("created") or 0),
    )


def transform_user(message: dict, session_id: str) -> dict:
    files = message.get("files") or []
    images = []
    for index, item in enumerate(files):
        mime = str(item.get("mime") or "")
        if not mime.startswith("image/"):
            continue
        name = sanitize_filename(item.get("name") or "", f"foto-{index + 1}")
        images.append(
            {
                "url": "/api/media/%s/%s/%s"
                % (quote(session_id), quote(message.get("id", "")), index),
                "name": name,
            }
        )
    created = (message.get("time") or {}).get("created")
    return {
        "id": message.get("id"),
        "role": "user",
        "text": message.get("text") or "",
        "images": images,
        "created": created,
        "completed": True,
    }


def transform_assistant(message: dict) -> dict:
    texts = []
    reasoning = []
    tools = []
    for part in message.get("content") or []:
        kind = part.get("type")
        if kind == "text":
            value = (part.get("text") or "").strip()
            if value:
                texts.append(value)
        elif kind == "reasoning":
            value = (part.get("text") or "").strip()
            if value:
                reasoning.append(value)
        elif kind == "tool":
            state = part.get("state") or {}
            status = state.get("status") or "running"
            if status == "streaming":
                status = "running"
            tools.append(
                {
                    "id": part.get("id"),
                    "name": part.get("name") or "tool",
                    "status": status,
                    "input": compact_json(state.get("input") or {}),
                }
            )
    t = message.get("time") or {}
    err = message.get("error") or {}
    model = message.get("model") or {}
    return {
        "id": message.get("id"),
        "role": "assistant",
        "text": "\n\n".join(texts),
        "reasoning": "\n\n".join(reasoning),
        "tools": tools,
        "created": t.get("created"),
        "completed": bool(t.get("completed")),
        "finish": message.get("finish"),
        "error": err.get("message") if isinstance(err, dict) and err.get("message") else "",
        "aborted": bool(isinstance(err, dict) and err.get("type") == "aborted"),
        "model": {
            "providerID": model.get("providerID"),
            "id": model.get("id"),
        },
    }


def transform_messages(session_id: str, messages: list) -> list:
    out = []
    for message in messages:
        kind = message.get("type")
        if kind == "user":
            out.append(transform_user(message, session_id))
        elif kind == "assistant":
            out.append(transform_assistant(message))
    return out


def pending_permissions(session_id: str) -> list:
    try:
        payload = oc().call(
            "GET", f"/api/session/{quote(session_id)}/permission", timeout=20
        )
    except (ApiError, RuntimeError):
        return []
    data = payload.get("data") if isinstance(payload, dict) else []
    requests = []
    for item in data or []:
        requests.append(
            {
                "id": item.get("id"),
                "action": item.get("action") or "tool",
                "resources": item.get("resources") or [],
                "message": item.get("message") or "",
            }
        )
    return requests


def compute_busy(session: dict, messages: list, active: dict) -> bool:
    """Gabungkan status aktif OpenCode dengan petunjuk waktu pesan terakhir."""
    busy = session_busy(session, active)
    if messages and messages[-1].get("type") == "user":
        # Baru saja mengirim prompt: beri waktu singkat sampai pesan asisten
        # muncul. Batas ini sengaja pendek agar prompt yang gagal tidak
        # membuat polling abadi.
        updated = ((session.get("time") or {}).get("updated") or 0) / 1000.0
        if time.time() - updated < 20:
            busy = True
    return busy


def chat_payload(session_id: str) -> dict:
    session = get_session(session_id)
    messages = get_messages(session_id)
    active = active_ids()
    busy = compute_busy(session, messages, active)
    return {
        "session": shape_session(session, active),
        "messages": transform_messages(session_id, messages),
        "busy": busy,
        "permissions": pending_permissions(session_id) if busy else [],
    }


def poll_payload(session_id: str) -> dict:
    session = get_session(session_id)
    # Hanya pesan asisten: pesan user bisa membawa data foto yang besar.
    messages = get_messages(session_id, only_type="assistant")
    active = active_ids()
    busy = session_busy(session, active)
    return {
        "session": shape_session(session, active),
        "messages": [transform_assistant(m) for m in messages],
        "busy": busy,
        "permissions": pending_permissions(session_id) if busy else [],
    }


def validate_model(body: dict) -> dict:
    model = body.get("model") if isinstance(body, dict) else None
    if not isinstance(model, dict):
        raise ApiError(400, "Model tidak valid.")
    provider = str(model.get("providerID") or "").strip()
    model_id = str(model.get("id") or "").strip()
    if not provider or not model_id:
        raise ApiError(400, "Model tidak lengkap.")
    models = fetch_models()
    for item in models:
        if item["providerID"] == provider and item["id"] == model_id:
            return {"providerID": provider, "id": model_id}
    raise ApiError(400, "Model tidak tersedia. Muat ulang halaman lalu coba lagi.")


def parse_upload_images(body: dict) -> list:
    images = body.get("images") if isinstance(body, dict) else None
    if images is None:
        images = []
    if not isinstance(images, list):
        raise ApiError(400, "Format foto tidak valid.")
    if len(images) > MAX_IMAGES:
        raise ApiError(400, f"Maksimal {MAX_IMAGES} foto per pesan.")

    files = []
    for index, item in enumerate(images):
        if not isinstance(item, dict):
            raise ApiError(400, "Format foto tidak valid.")
        data_url = str(item.get("dataUrl") or "")
        match = re.fullmatch(
            r"data:(image/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)",
            data_url,
            flags=re.IGNORECASE,
        )
        if not match:
            raise ApiError(400, f"Foto ke-{index + 1} tidak valid.")
        declared = match.group(1).lower()
        if declared not in ALLOWED_IMAGE_MIME:
            raise ApiError(
                400,
                "Format foto harus PNG, JPG, WEBP, atau GIF.",
            )
        encoded = re.sub(r"\s+", "", match.group(2))
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError):
            raise ApiError(400, f"Foto ke-{index + 1} rusak atau tidak lengkap.")
        if not raw:
            raise ApiError(400, f"Foto ke-{index + 1} kosong.")
        if len(raw) > MAX_IMAGE_BYTES:
            raise ApiError(
                413,
                "Foto terlalu besar. Maksimal %d MB per foto."
                % (MAX_IMAGE_BYTES // (1024 * 1024)),
            )
        detected = detect_image_mime(raw)
        if not detected or detected != declared:
            raise ApiError(
                400,
                f"Foto ke-{index + 1} bukan file gambar yang didukung.",
            )
        fallback = "foto-%d%s" % (index + 1, ALLOWED_IMAGE_MIME[detected])
        name = sanitize_filename(item.get("name") or "", fallback)
        if not name.lower().endswith(
            tuple(ALLOWED_IMAGE_MIME.values())
        ):
            name += ALLOWED_IMAGE_MIME[detected]
        files.append(
            {
                "uri": "data:%s;base64,%s" % (detected, encoded),
                "name": name,
            }
        )
    return files


# ---------------------------------------------------------------------------
# Cache media
# ---------------------------------------------------------------------------


class MediaCache:
    def __init__(self, limit: int):
        self.limit = limit
        self.size = 0
        self.lock = threading.Lock()
        self.data = OrderedDict()

    def get(self, key):
        with self.lock:
            value = self.data.get(key)
            if value is None:
                return None
            self.data.move_to_end(key)
            return value

    def put(self, key, value):
        _, _, raw = value
        with self.lock:
            if key in self.data:
                return
            self.data[key] = value
            self.size += len(raw)
            while self.size > self.limit and self.data:
                _, old = self.data.popitem(last=False)
                self.size -= len(old[2])


MEDIA_CACHE = MediaCache(MEDIA_CACHE_BYTES)


def media_from_message(session_id: str, message_id: str, index: int):
    key = (session_id, message_id, index)
    cached = MEDIA_CACHE.get(key)
    if cached:
        return cached
    if not valid_message_id(message_id):
        raise ApiError(404, "Foto tidak ditemukan.")
    payload = oc().call(
        "GET",
        f"/api/session/{quote(session_id)}/message/{quote(message_id)}",
        timeout=60,
    )
    message = payload.get("data") if isinstance(payload, dict) else None
    if not message or message.get("type") != "user":
        raise ApiError(404, "Foto tidak ditemukan.")
    files = message.get("files") or []
    if index < 0 or index >= len(files):
        raise ApiError(404, "Foto tidak ditemukan.")

    # Simpan semua foto pada pesan ini sekaligus, supaya 4 gambar tidak
    # memicu 4 kali pengambilan pesan yang sama.
    for i, item in enumerate(files):
        mime = str(item.get("mime") or "")
        if not mime.startswith("image/"):
            continue
        encoded = item.get("data")
        raw = b""
        if encoded:
            try:
                raw = base64.b64decode(str(encoded))
            except (binascii.Error, ValueError):
                raw = b""
        if not raw:
            uri = str(item.get("uri") or "")
            match = re.fullmatch(
                r"data:image/[A-Za-z0-9.+-]+;base64,(.+)", uri, re.DOTALL
            )
            if match:
                try:
                    raw = base64.b64decode(re.sub(r"\s+", "", match.group(1)))
                except (binascii.Error, ValueError):
                    raw = b""
        if not raw:
            continue
        name = sanitize_filename(item.get("name") or "", f"foto-{i + 1}")
        if mime not in ALLOWED_IMAGE_MIME:
            mime = detect_image_mime(raw) or "application/octet-stream"
        MEDIA_CACHE.put((session_id, message_id, i), (mime, name, raw))

    cached = MEDIA_CACHE.get(key)
    if not cached:
        raise ApiError(404, "Foto tidak ditemukan.")
    return cached


# ---------------------------------------------------------------------------
# Download source web
# ---------------------------------------------------------------------------

DOWNLOAD_ROOT_FILES = (
    "server.py",
    "start.sh",
    "README.md",
    "LICENSE",
    "VERSION",
    ".gitignore",
)
DOWNLOAD_ARCHIVE_ROOT = "ai-web"


def iter_download_files():
    """Daftar file source aman; jangan pernah sertakan data runtime/secrets."""
    for name in DOWNLOAD_ROOT_FILES:
        path = APP_DIR / name
        if path.is_file() and not path.is_symlink():
            yield path

    if PUBLIC_DIR.is_dir() and not PUBLIC_DIR.is_symlink():
        for path in sorted(PUBLIC_DIR.rglob("*")):
            if path.is_symlink() or not path.is_file():
                continue
            parts = path.relative_to(APP_DIR).parts
            if "__pycache__" in parts or ".DS_Store" in parts:
                continue
            if path.suffix in (".pyc", ".pyo"):
                continue
            yield path


def build_download_archive() -> bytes:
    """Buat ZIP berisi kode + aset web, bukan log, kata sandi, atau sesi."""
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in iter_download_files():
            relative = path.relative_to(APP_DIR).as_posix()
            arcname = f"{DOWNLOAD_ARCHIVE_ROOT}/{relative}"
            archive.write(str(path), arcname=arcname)
    return output.getvalue()


def send_download_response(handler, raw: bytes, filename: str, content_type: str):
    handler.send_response(200)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(raw)))
    handler.send_header("Cache-Control", "no-store")
    handler.send_header(
        "Content-Disposition",
        'attachment; filename="%s"' % filename.replace('"', ""),
    )
    handler.security_headers()
    handler.end_headers()
    if handler.command != "HEAD":
        try:
            handler.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass


# ---------------------------------------------------------------------------
# Handler HTTP
# ---------------------------------------------------------------------------


SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": (
        "default-src 'self'; "
        "img-src 'self' data: blob:; "
        "style-src 'self' 'unsafe-inline'; "
        "script-src 'self'; "
        "connect-src 'self'; "
        "font-src 'self' data:; "
        "base-uri 'none'; "
        "form-action 'none'; "
        "frame-ancestors 'none'"
    ),
}


class Handler(BaseHTTPRequestHandler):
    server_version = "Lensa/" + APP_VERSION
    protocol_version = "HTTP/1.1"

    # -- logging ---------------------------------------------------------
    def log_message(self, fmt, *args):
        log.info("%s - %s", self.address_string(), fmt % args)

    # -- helpers ---------------------------------------------------------
    def security_headers(self):
        for key, value in SECURITY_HEADERS.items():
            self.send_header(key, value)

    def send_json(self, status: int, obj, extra_headers=None):
        raw = safe_json(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.security_headers()
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def send_no_content(self):
        self.send_response(204)
        self.send_header("Cache-Control", "no-store")
        self.security_headers()
        self.end_headers()

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ApiError(400, "Content-Length tidak valid.")
        if length > MAX_BODY_BYTES:
            raise ApiError(413, "Data terlalu besar.")
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            value = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "JSON tidak valid.")
        if not isinstance(value, dict):
            raise ApiError(400, "Body harus berupa objek JSON.")
        return value

    # -- dispatch --------------------------------------------------------
    def do_GET(self):
        self.dispatch("GET")

    def do_HEAD(self):
        self.dispatch("HEAD")

    def do_POST(self):
        self.dispatch("POST")

    def do_PATCH(self):
        self.dispatch("PATCH")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method: str):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        try:
            if path == "/download" and method in ("GET", "HEAD"):
                self.serve_static("/download.html")
            elif path.startswith("/api/"):
                self.route_api(method, path, parsed)
            elif method in ("GET", "HEAD"):
                self.serve_static(path)
            else:
                raise ApiError(405, "Metode tidak diizinkan.")
        except ApiError as exc:
            self.send_json(exc.status, {"error": exc.message})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # noqa: BLE001
            log.error("Kesalahan server: %s\n%s", exc, traceback.format_exc())
            try:
                self.send_json(
                    500,
                    {
                        "error": "Kesalahan internal Lensa. Cek log server.",
                        "detail": str(exc)[:300],
                    },
                )
            except (BrokenPipeError, ConnectionResetError):
                pass

    def route_api(self, method: str, path: str, parsed):
        # GET /api/download-all — ZIP source web tanpa data runtime/secrets.
        if path == "/api/download-all" and method in ("GET", "HEAD"):
            raw = build_download_archive()
            return send_download_response(
                self,
                raw,
                f"lensa-web-{APP_VERSION}.zip",
                "application/zip",
            )

        # GET /api/health
        if method == "GET" and path == "/api/health":
            try:
                oc().ensure_started()
                ok = oc().ready
                err = ""
            except Exception as exc:  # noqa: BLE001
                ok = False
                err = str(exc)
            return self.send_json(
                200 if ok else 503,
                {
                    "ok": ok,
                    "app": APP_VERSION,
                    "workspace": str(WORKSPACE),
                    "error": err,
                },
            )

        # GET /api/bootstrap
        if method == "GET" and path == "/api/bootstrap":
            oc_start()
            info = {}
            try:
                info = oc().call("GET", "/api/info", timeout=30) or {}
            except (ApiError, RuntimeError):
                pass
            models = fetch_models(force=True)
            default = choose_default_model(models)
            sessions = list_sessions()
            return self.send_json(
                200,
                {
                    "ok": True,
                    "app": {"name": APP_NAME, "version": APP_VERSION},
                    "opencode": {
                        "version": info.get("version") or "",
                        "urls": info.get("urls") or [],
                    },
                    "workspace": str(WORKSPACE),
                    "models": models,
                    "defaultModel": default,
                    "sessions": sessions,
                    "limits": {
                        "maxImages": MAX_IMAGES,
                        "maxImageMB": MAX_IMAGE_BYTES // (1024 * 1024),
                        "maxText": MAX_TEXT_CHARS,
                    },
                },
            )

        # /api/sessions
        if path == "/api/sessions" and method == "GET":
            oc_start()
            return self.send_json(200, {"sessions": list_sessions()})

        if path == "/api/sessions" and method == "POST":
            oc_start()
            body = self.read_json()
            model = validate_model(body)
            agent = str(body.get("agent") or "build").strip() or "build"
            payload = oc().call(
                "POST",
                "/api/session",
                {
                    "model": model,
                    "agent": agent,
                    "location": {"directory": str(WORKSPACE)},
                },
                timeout=90,
            )
            session = payload.get("data") if isinstance(payload, dict) else None
            if not session:
                raise ApiError(502, "OpenCode tidak mengembalikan sesi.")
            return self.send_json(
                201,
                {"session": shape_session(session, active_ids())},
            )

        # /api/sessions/<id>
        match = re.fullmatch(r"/api/sessions/([^/]+)", path)
        if match:
            session_id = match.group(1)
            if method == "GET":
                oc_start()
                return self.send_json(200, chat_payload(session_id))
            if method == "PATCH":
                oc_start()
                body = self.read_json()
                title = re.sub(r"\s+", " ", str(body.get("title") or "")).strip()
                if not title or len(title) > MAX_TITLE_CHARS:
                    raise ApiError(
                        400,
                        "Judul harus 1-%d karakter." % MAX_TITLE_CHARS,
                    )
                get_session(session_id)
                oc().call(
                    "PATCH",
                    f"/api/session/{quote(session_id)}",
                    {"title": title},
                    timeout=45,
                )
                return self.send_no_content()
            if method == "DELETE":
                oc_start()
                get_session(session_id)
                oc().call(
                    "DELETE",
                    f"/api/session/{quote(session_id)}",
                    timeout=45,
                )
                return self.send_no_content()
            raise ApiError(405, "Metode tidak diizinkan.")

        # /api/sessions/<id>/messages
        match = re.fullmatch(r"/api/sessions/([^/]+)/messages", path)
        if match and method == "POST":
            oc_start()
            session_id = match.group(1)
            get_session(session_id)
            body = self.read_json()
            text = str(body.get("text") or "").strip()
            if len(text) > MAX_TEXT_CHARS:
                raise ApiError(
                    400,
                    "Pesan terlalu panjang (maks %d karakter)." % MAX_TEXT_CHARS,
                )
            files = parse_upload_images(body)
            if not text and not files:
                raise ApiError(400, "Tulis pesan atau lampirkan foto.")
            if not text:
                text = "Tolong jelaskan foto ini secara detail."
            try:
                payload = oc().call(
                    "POST",
                    f"/api/session/{quote(session_id)}/prompt",
                    {"text": text, "files": files},
                    timeout=120,
                )
            except ApiError as exc:
                if exc.status == 409:
                    raise ApiError(
                        409,
                        "AI masih menjawab pesan sebelumnya. Tunggu atau tekan tombol berhenti.",
                    )
                raise
            return self.send_json(202, {"ok": True, "data": payload.get("data") if isinstance(payload, dict) else None})

        # /api/sessions/<id>/poll
        match = re.fullmatch(r"/api/sessions/([^/]+)/poll", path)
        if match and method == "GET":
            oc_start()
            return self.send_json(200, poll_payload(match.group(1)))

        # /api/sessions/<id>/model
        match = re.fullmatch(r"/api/sessions/([^/]+)/model", path)
        if match and method == "POST":
            oc_start()
            session_id = match.group(1)
            get_session(session_id)
            body = self.read_json()
            model = validate_model(body)
            oc().call(
                "POST",
                f"/api/session/{quote(session_id)}/model",
                {"model": model},
                timeout=45,
            )
            return self.send_no_content()

        # /api/sessions/<id>/interrupt
        match = re.fullmatch(r"/api/sessions/([^/]+)/interrupt", path)
        if match and method == "POST":
            oc_start()
            session_id = match.group(1)
            get_session(session_id)
            payload = oc().call(
                "POST",
                f"/api/session/{quote(session_id)}/interrupt",
                {},
                timeout=30,
            )
            return self.send_json(200, payload or {})

        # /api/sessions/<id>/permissions/<requestID>
        match = re.fullmatch(
            r"/api/sessions/([^/]+)/permissions/([^/]+)", path
        )
        if match and method == "POST":
            oc_start()
            session_id, request_id = match.group(1), match.group(2)
            get_session(session_id)
            body = self.read_json()
            decision = str(body.get("decision") or "")
            if decision not in ("once", "always", "reject"):
                raise ApiError(400, "Keputusan izin tidak valid.")
            oc().call(
                "POST",
                f"/api/session/{quote(session_id)}/permission/{quote(request_id)}/reply",
                {"decision": decision},
                timeout=30,
            )
            return self.send_no_content()

        # /api/media/<sessionID>/<messageID>/<index>
        match = re.fullmatch(r"/api/media/([^/]+)/([^/]+)/(\d+)", path)
        if match and method == "GET":
            session_id = match.group(1)
            get_session(session_id)
            mime, name, raw = media_from_message(
                session_id, match.group(2), int(match.group(3))
            )
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(raw)))
            # Header HTTP hanya Latin-1; nama non-ASCII diganti agar aman.
            header_name = (
                name.encode("ascii", "replace").decode("ascii").replace('"', "")
                or "foto"
            )
            self.send_header(
                "Content-Disposition",
                'inline; filename="%s"' % header_name,
            )
            self.send_header("Cache-Control", "private, max-age=3600")
            self.security_headers()
            self.end_headers()
            if self.command != "HEAD":
                try:
                    self.wfile.write(raw)
                except (BrokenPipeError, ConnectionResetError):
                    pass
            return

        raise ApiError(404, "Endpoint tidak ditemukan.")

    # -- static ----------------------------------------------------------
    def serve_static(self, path: str):
        if path in ("", "/"):
            path = "/index.html"
        relative = path.lstrip("/")
        target = (PUBLIC_DIR / relative).resolve()
        public_root = str(PUBLIC_DIR.resolve())
        if not (
            str(target) == public_root
            or str(target).startswith(public_root + os.sep)
        ):
            raise ApiError(404, "File tidak ditemukan.")
        if not target.is_file():
            raise ApiError(404, "File tidak ditemukan.")

        raw = target.read_bytes()
        mime = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        extra = {
            "text/html": "text/html; charset=utf-8",
            "text/css": "text/css; charset=utf-8",
            "text/javascript": "text/javascript; charset=utf-8",
            "application/javascript": "text/javascript; charset=utf-8",
            "image/svg+xml": "image/svg+xml",
        }
        mime = extra.get(mime, mime)
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-cache")
        self.security_headers()
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="Lensa - web chat AI + upload foto dengan OpenCode."
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("LENSA_HOST", "127.0.0.1"),
        help="Alamat bind web (default 127.0.0.1). Pakai 0.0.0.0 untuk LAN.",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("PORT", "8088")),
        help="Port web (default 8088).",
    )
    parser.add_argument(
        "--api-port",
        type=int,
        default=int(os.environ.get("LENSA_API_PORT", "0")),
        help="Port server OpenCode privat (default: acak).",
    )
    parser.add_argument(
        "--workspace",
        default=os.environ.get("LENSA_WORKSPACE", str(DEFAULT_WORKSPACE)),
        help="Folder kerja untuk tools OpenCode.",
    )
    parser.add_argument(
        "--model",
        default=os.environ.get("LENSA_MODEL", ""),
        help="Model awal, mis. opencode/deepseek-v4.1-flash-free.",
    )
    parser.add_argument(
        "--log-level",
        default=os.environ.get("LENSA_LOG_LEVEL", "info"),
        choices=["debug", "info", "warning", "error"],
    )
    return parser.parse_args(argv)


def bind_server(host: str, preferred: int):
    candidates = [preferred] if preferred else [0]
    if preferred:
        candidates += [preferred + i for i in range(1, 21)]
    last_error = None
    for port in candidates:
        try:
            return Server((host, port), Handler)
        except OSError as exc:
            last_error = exc
            if port == 0:
                break
    raise SystemExit(
        "Tidak bisa membuka port %s: %s" % (preferred, last_error)
    )


def main(argv=None):
    global WORKSPACE, DEFAULT_MODEL, OC

    args = parse_args(argv or sys.argv[1:])
    logging.basicConfig(
        level=getattr(logging, args.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )

    WORKSPACE = Path(args.workspace).expanduser().resolve()
    WORKSPACE.mkdir(parents=True, exist_ok=True)
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    PUBLIC_DIR.mkdir(parents=True, exist_ok=True)
    DEFAULT_MODEL = args.model

    agents_file = WORKSPACE / "AGENTS.md"
    if not agents_file.exists():
        agents_file.write_text(
            "# Lensa\n\n"
            "Kamu adalah asisten AI di aplikasi web Lensa, yang ditenagai OpenCode.\n\n"
            "- Jawab dengan bahasa yang sama dengan pengguna (default Bahasa Indonesia).\n"
            "- Jika pengguna melampirkan foto, perhatikan gambarnya dengan teliti. "
            "Bacakan teks yang terlihat, jelaskan objek, dan jangan mengarang detail.\n"
            "- Gunakan Markdown yang rapi: paragraf pendek, daftar bila perlu, "
            "dan blok kode untuk kode.\n"
            "- Kamu boleh memakai tools di folder kerja ini bila tugasnya memang "
            "memerlukan. Jangan menyentuh file di luar folder kerja.\n"
            "- Jangan membocorkan rahasia, token, atau isi file .env.\n",
            encoding="utf-8",
        )

    cleanup_stale_server()
    OC = OpenCodeServer(WORKSPACE, args.api_port)
    atexit.register(OC.stop)
    try:
        OC.ensure_started()
        log.info("OpenCode siap (port privat %s)", OC.port)
    except Exception as exc:  # noqa: BLE001
        log.error("OpenCode belum siap: %s", exc)
        log.error("Web tetap dijalankan; Lensa akan mencoba lagi saat dibuka.")

    httpd = bind_server(args.host, args.port)
    actual_port = httpd.server_address[1]

    def shutdown_handler(signum=None, frame=None):
        log.info("Menghentikan Lensa...")
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, shutdown_handler)
    signal.signal(signal.SIGTERM, shutdown_handler)

    print("")
    print("  %s v%s" % (APP_NAME, APP_VERSION))
    print("  ------------------------------------------")
    print("  Buka di browser : http://localhost:%d" % actual_port)
    if args.host in ("0.0.0.0", "::", ""):
        ip = local_ip()
        if ip:
            print("  Dari perangkat lain : http://%s:%d" % (ip, actual_port))
        print("  PERINGATAN: server terbuka ke jaringan. Gunakan hanya di")
        print("  jaringan tepercaya karena AI dapat menjalankan tools.")
    if not OC.ready:
        print("  OpenCode        : BELUM SIAP (lihat data/opencode.log)")
    else:
        print("  OpenCode        : privat, siap")
    print("")

    try:
        httpd.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            httpd.server_close()
        except Exception:
            pass
        if OC is not None:
            OC.stop()
        log.info("Lensa berhenti.")


if __name__ == "__main__":
    main()
