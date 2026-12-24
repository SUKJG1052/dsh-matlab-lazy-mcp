#!/usr/bin/env python3
"""Run the official MATLAB MCP server with an on-demand shared MATLAB session.

DSH's stdio client runs this file with the same MCP server arguments that
would otherwise be passed to matlab-mcp-server.exe.  The launcher is a small
stdio proxy in front of the official server:

  * It starts the official server immediately, so DSH startup and tool
    discovery do not need MATLAB and use no MATLAB memory.
  * On the first request that actually needs MATLAB (`tools/call`,
    `resources/read`, ...), it reuses an already healthy shared MATLAB session
    or starts one in an interactive `-nodesktop -wait -r` process (never
    `-batch`, which does not service connector eval requests while busy), waits
    for MATLAB's connector session file and TCP listener, then forwards the
    request.  Later requests reuse the healthy session.
  * After IDLE_TIMEOUT_SECONDS without a MATLAB request (and no request in
    flight), or when the DSH stdio connection closes, it asks the holder to
    stop MATLAB so memory is released.  The next request cold-starts it again.

The helper "__hold" mode is an implementation detail: it owns MATLAB's stdin
pipe and stays alive so MATLAB remains at its idle command prompt.
"""

from __future__ import annotations

import csv
import io
import json
import math
import msvcrt
import os
import queue
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
from contextlib import closing, contextmanager
from pathlib import Path


LAUNCHER_DIR = Path(__file__).resolve().parent
PLUGIN_DIR = LAUNCHER_DIR.parent


def _env_path(name: str, default: Path) -> Path:
    """Return an env-configured path, falling back to the packaged default."""
    raw = os.environ.get(name, "").strip()
    return Path(raw).expanduser() if raw else Path(default)


# All mutable state lives under the plugin data directory, never in the
# installed package or the caller's workspace.  The DSH host computes these
# paths and passes them in; the defaults keep the launcher usable standalone.
DSH_HOME_DIR = _env_path("DSH_HOME", Path.home() / ".dsh")
DATA_DIR = _env_path("MATLAB_LAZY_DATA_DIR", DSH_HOME_DIR / "matlab-lazy-mcp")
V1_ROOT = _env_path(
    "MATLAB_LAZY_ARTIFACTS_DIR",
    PLUGIN_DIR / "vendor" / "matlab-agentic-toolkits" / "v1",
)
SERVER_EXE = _env_path(
    "MATLAB_LAZY_SERVER_EXE", V1_ROOT / "bin" / "matlab-mcp-server.exe"
)
WORKSPACE_ROOT = _env_path("MATLAB_LAZY_WORKSPACE", Path.home())
BOOT_M = LAUNCHER_DIR / "matlab_mcp_shared_boot.m"
BOOT_DIR = DATA_DIR / "boot"
STAGED_BOOT_M = BOOT_DIR / "matlab_mcp_shared_boot.m"
STATE_DIR = DATA_DIR / "state"
TMP_DIR = DATA_DIR / "tmp"
MCP_LOGS_DIR = DATA_DIR / "mcp-error-logs"
LEGACY_LOGS_DIR = DATA_DIR / "logs"

READY_FILE = STATE_DIR / "shared_matlab.ready"
STOP_FILE = STATE_DIR / "shared_matlab.stop"
PID_FILE = STATE_DIR / "shared_matlab.pid.json"
HOLDER_INFO = STATE_DIR / "shared_matlab.holder.json"
BOOT_STATUS_FILE = STATE_DIR / "shared_matlab.boot_status.txt"
CLEANUP_STATUS_FILE = STATE_DIR / "shared_matlab.cleanup.txt"
CLEANUP_STATUS_MAX_BYTES = 1024
# Longest `--log-folder` the official server can use (B-020).  It binds an
# AF_UNIX watchdog socket there, and Windows refuses the bind once that path
# passes its socket-path limit.  Measured on this machine: a log folder of 80
# characters still starts and 81 exits 1 with "Failed to initialize MCP
# Server", i.e. the fixed "watchdog-<id>.sock" suffix is what has to fit.
LOG_FOLDER_MAX_PATH = 80
LOCK_FILE = STATE_DIR / "shared_matlab.launcher.lock"
GEN_FILE = STATE_DIR / "shared_matlab.gen"
LEASE_DIR = STATE_DIR / "launchers"
# One lease file per launcher connection, named by the launcher's own PID. The
# file's mtime is refreshed on every MATLAB request, so peers can tell whether
# anyone is still using the shared session.
LEASE_FILE = LEASE_DIR / f"{os.getpid()}.lease"
LOCK_POLL_SECONDS = 0.25

def _probe_matlab_exe() -> Path | None:
    for key in ("MATLAB_MCP_MATLAB_EXE", "MATLAB_LAZY_MATLAB_EXE", "MATLAB_ROOT"):
        raw = os.environ.get(key, "").strip()
        if not raw:
            continue
        if key == "MATLAB_ROOT":
            cand = Path(raw) / "bin" / "matlab.exe"
        else:
            cand = Path(raw).expanduser()
        if cand.is_file():
            return cand
    # PATH probe
    path_env = os.environ.get("PATH", "") + os.pathsep + os.environ.get("Path", "")
    for d in path_env.split(os.pathsep):
        d = d.strip().strip('"')
        if not d:
            continue
        cand = Path(d) / "matlab.exe"
        if cand.is_file():
            return cand
    return None

_MATLAB_MISSING_SENTINEL = Path("__MATLAB_NOT_FOUND__")
MATLAB_EXE = _probe_matlab_exe() or _MATLAB_MISSING_SENTINEL
APPDATA = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming"))
SESSION_FILE = APPDATA / "MathWorks" / "MATLAB MCP Server" / "v1" / "sessionDetails.json"
SESSION_WAIT_SECONDS = 120.0
DEFAULT_IDLE_TIMEOUT_SECONDS = 300.0
DEFAULT_TMP_MAX_MIB = 128.0
TMP_RETENTION_SECONDS = 21600.0  # only tmp entries older than 6h may be removed
HEALTH_CACHE_TTL_SECONDS = 3.0  # admission-only fast path in ensure_shared_matlab
# Stop-wait budgets: single source of truth for the launcher's three wait sites.
HOLDER_SHUTDOWN_BUDGET = 15.0  # _stop_holder(): holder.wait timeout
MAIN_EXIT_STOP_BUDGET = 30.0  # main() finally: wait for holder to stop MATLAB
STOP_WAIT_SECONDS = 45.0  # idle_monitor(): wait for holder to stop MATLAB
# Per-operation lock budgets.  The lock now protects a single session
# transition instead of an entire DSH connection, so one launcher can start,
# reuse, or reclaim the shared session without blocking another launcher's
# MCP handshake for minutes.
PREPARE_LOCK_WAIT_SECONDS = 5.0  # _run_proxy(): startup cleanup
EXIT_LOCK_WAIT_SECONDS = 5.0  # _run_proxy() finally: final stop decision
# A launcher lease older than this belongs to a process that no longer exists.
LAUNCHER_LEASE_MAX_AGE_SECONDS = 7 * 24 * 3600.0
# Replaceable clock references: tests patch these module attributes with
# ``mock.patch.object`` to drive the wait loops deterministically.
_now = time.monotonic
_sleep = time.sleep
_wall_now = time.time
# (monotonic timestamp, healthy) admission cache; never authorises deletion/stop.
_health_cache: tuple[float, bool] | None = None
MATLAB_REQUEST_METHODS = frozenset(
    {"tools/call", "resources/read", "prompts/get", "completion/complete"}
)


def _ensure_dirs() -> None:
    for path in (BOOT_DIR, STATE_DIR, TMP_DIR, WORKSPACE_ROOT):
        path.mkdir(parents=True, exist_ok=True)


def _write_cleanup_status(reason: str, **extra) -> None:
    """Overwrite the bounded single-line cleanup status (never appended)."""
    record: dict = {
        "reason": str(reason)[:256],
        "skipped": str(reason)[:256],
        "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    for key, value in extra.items():
        name = str(key)[:64]
        if isinstance(value, str):
            record[name] = value[:256]
        elif isinstance(value, (int, float, bool)) or value is None:
            record[name] = value
    try:
        raw = json.dumps(
            record, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        if len(raw) > CLEANUP_STATUS_MAX_BYTES:
            record = {
                "reason": str(reason)[:256],
                "skipped": str(reason)[:256],
                "time": record["time"],
            }
            raw = json.dumps(
                record, ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
        if len(raw) > CLEANUP_STATUS_MAX_BYTES:
            record = {"reason": str(reason)[:128]}
            raw = json.dumps(
                record, ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
        if len(raw) > CLEANUP_STATUS_MAX_BYTES:
            return
        CLEANUP_STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
        CLEANUP_STATUS_FILE.write_text(raw.decode("utf-8"), encoding="utf-8")
    except (OSError, ValueError, TypeError):
        pass


def _stage_boot_script() -> Path:
    """Stage the MATLAB boot helper outside the installed package path.

    MATLAB's ``run()`` rejects a script below a directory beginning with
    ``@`` (such as a scoped package under ``node_modules\\@local``). Copying
    the helper into the mutable data directory gives MATLAB a clean path while
    keeping the bundle itself immutable.
    """
    _ensure_dirs()
    if BOOT_M.resolve() != STAGED_BOOT_M.resolve():
        STAGED_BOOT_M.write_bytes(BOOT_M.read_bytes())
    return STAGED_BOOT_M


def _tmp_max_mib() -> float:
    """Return the configured tmp quota in MiB; zero or less disables cleanup."""
    raw = os.environ.get("MATLAB_LAZY_TMP_MAX_MIB", "").strip()
    if not raw:
        return DEFAULT_TMP_MAX_MIB
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_TMP_MAX_MIB
    if not math.isfinite(value) or value < 0:
        return DEFAULT_TMP_MAX_MIB
    return value


def _tree_usage(root: Path) -> tuple[int, int]:
    """Return (logical bytes, file count) below root without following links."""
    total_bytes = 0
    file_count = 0
    if not root.is_dir():
        return 0, 0
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        else:
                            total_bytes += entry.stat(follow_symlinks=False).st_size
                            file_count += 1
                    except OSError:
                        continue
        except OSError:
            continue
    return total_bytes, file_count


def _rmtree_onerror(function, path, _excinfo) -> None:
    """Make a read-only Windows entry writable once and retry deletion."""
    try:
        os.chmod(path, stat.S_IWRITE)
        function(path)
    except OSError:
        pass


def _remove_entry(path: Path) -> bool:
    """Best-effort removal of one file or directory tree. Never follows links."""
    if not os.path.lexists(path):
        return True
    try:
        if path.is_symlink():
            path.unlink()
        elif path.is_dir():
            shutil.rmtree(path, onerror=_rmtree_onerror)
        else:
            try:
                path.unlink()
            except OSError:
                os.chmod(path, stat.S_IWRITE)
                path.unlink()
    except OSError:
        pass
    return not os.path.lexists(path)


def cleanup_tmp_if_needed(
    max_mib: float | None = None, *, allow_while_running: bool = False
) -> dict:
    """Clear runtime tmp when it exceeds the quota.

    Called only before MATLAB starts and after MATLAB has stopped, because the
    large session caches inside tmp are locked while MATLAB is running. If a
    locked entry cannot be removed, it is left in place for the next check.

    Before deleting anything this re-probes the shared session.  A healthy
    session means MATLAB may still be using tmp, so the whole round is skipped.
    ``allow_while_running=True`` is reserved for the holder's ``finally`` block
    after MATLAB has been confirmed exited (and for explicit stub tests).

    When the quota is exceeded only top-level entries whose mtime is older than
    TMP_RETENTION_SECONDS (6h) are removed; younger entries are kept and
    reported as ``kept_entries``.
    """
    limit_mib = _tmp_max_mib() if max_mib is None else max_mib
    before_bytes, before_files = _tree_usage(TMP_DIR)
    limit_bytes = max(0, int(limit_mib * 1024 * 1024))
    result = {
        "limit_bytes": limit_bytes,
        "before_bytes": before_bytes,
        "before_files": before_files,
        "after_bytes": before_bytes,
        "after_files": before_files,
        "removed_entries": 0,
        "failed_entries": 0,
        "kept_entries": 0,
        "cleaned": False,
        "skipped": None,
    }
    # Hard gate: "stop requested" is not "MATLAB stopped".  Always probe
    # freshly here, even if the caller just waited for a stop request.
    if not allow_while_running and _probe_session_healthy():
        result["skipped"] = "matlab-running"
        _write_cleanup_status("matlab-running", phase="cleanup")
        return result
    if limit_mib <= 0 or before_bytes <= limit_bytes:
        return result
    try:
        entries = list(TMP_DIR.iterdir())
    except OSError:
        entries = []
    now = _wall_now()
    for entry in entries:
        try:
            mtime = entry.lstat().st_mtime
        except OSError:
            result["kept_entries"] += 1
            continue
        if now - mtime <= TMP_RETENTION_SECONDS:
            # Fresh entries may belong to a live tool call or another process.
            result["kept_entries"] += 1
            continue
        if _remove_entry(entry):
            result["removed_entries"] += 1
        elif os.path.lexists(entry):
            result["failed_entries"] += 1
    after_bytes, after_files = _tree_usage(TMP_DIR)
    result["after_bytes"] = after_bytes
    result["after_files"] = after_files
    result["cleaned"] = after_bytes < before_bytes
    return result


def _remove_ephemeral_logs(attempts: int = 12) -> bool:
    """Delete the official server's current-run error log directory."""
    for attempt in range(max(1, attempts)):
        if _remove_entry(MCP_LOGS_DIR):
            return True
        if attempt + 1 < attempts:
            _sleep(0.15)
    return not os.path.lexists(MCP_LOGS_DIR)


def _prepare_runtime_files() -> None:
    """Remove historical logs and close stale official-server error logs."""
    _ensure_dirs()
    _remove_entry(LEGACY_LOGS_DIR)
    _remove_ephemeral_logs()
    cleanup_tmp_if_needed()


def _read_json(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def _process_alive(pid: int | str | None) -> bool:
    try:
        wanted = int(pid)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False
    if wanted <= 0:
        return False
    try:
        result = subprocess.run(
            ["tasklist", "/FI", f"PID eq {wanted}", "/FO", "CSV", "/NH"],
            capture_output=True,
            text=True,
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    for row in csv.reader(io.StringIO(result.stdout or "")):
        if len(row) >= 2 and row[1].strip() == str(wanted):
            return True
    return False


def _tcp_listening(port: int) -> bool:
    try:
        with closing(socket.create_connection(("127.0.0.1", int(port)), timeout=1.0)):
            return True
    except (OSError, ValueError, TypeError):
        return False


def _session_details() -> dict | None:
    return _read_json(SESSION_FILE)


def _session_healthy(details: dict | None) -> bool:
    if not details:
        return False
    try:
        port = int(details.get("port", 0))
        pid = int(details.get("pid", 0))
    except (TypeError, ValueError):
        return False
    return port > 0 and pid > 0 and _process_alive(pid) and _tcp_listening(port)


def _invalidate_health_cache() -> None:
    global _health_cache
    _health_cache = None


def _remember_health(healthy: bool) -> None:
    global _health_cache
    _health_cache = (_now(), bool(healthy))


def _probe_session_healthy() -> bool:
    """Fresh probe (tasklist + TCP), also refreshing the admission cache.

    Cleanup gates, stop ownership, lock arbitration and the first-start
    decision call this directly: they must never trust a cached result.
    """
    try:
        healthy = bool(_session_healthy(_session_details()))
    except Exception:
        _invalidate_health_cache()
        raise
    _remember_health(healthy)
    return healthy


def _session_healthy_cached() -> bool:
    """Admission fast path for ensure_shared_matlab() with a 3.0s TTL."""
    cached = _health_cache
    if cached is not None:
        age = _now() - cached[0]
        if 0 <= age < HEALTH_CACHE_TTL_SECONDS:
            return cached[1]
    return _probe_session_healthy()


def _try_acquire_launcher_lock():
    """Try once to take the cross-process launcher byte lock; None if busy."""
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        handle = open(LOCK_FILE, "a+b")
    except OSError:
        return None
    try:
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        try:
            handle.close()
        except OSError:
            pass
        return None
    return handle


def _release_launcher_lock(handle) -> None:
    if handle is None:
        return
    try:
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    except (OSError, ValueError):
        pass
    try:
        handle.close()
    except OSError:
        pass


@contextmanager
def _launcher_lock(wait_timeout: float = SESSION_WAIT_SECONDS):
    """Hold the cross-process launcher lock for one session transition.

    Only MATLAB start/stop/cleanup decisions run under the lock.  A launcher
    never keeps the byte lock merely because its MCP connection is open, so a
    second DSH process is not forced into a permanent reuse-only state.
    """
    handle = _acquire_launcher_lock(wait_timeout)
    try:
        yield handle is not None
    finally:
        _release_launcher_lock(handle)


def _touch_launcher_lease() -> None:
    """Publish this launcher's liveness and latest MATLAB activity."""
    try:
        LEASE_DIR.mkdir(parents=True, exist_ok=True)
        LEASE_FILE.touch(exist_ok=True)
    except OSError:
        pass


def _remove_launcher_lease() -> None:
    try:
        LEASE_FILE.unlink(missing_ok=True)
    except OSError:
        pass


def _other_launcher_leases(*, max_age: float | None = None) -> list[float]:
    """Return mtimes of other live launcher leases, pruning dead ones.

    A lease is the file a launcher connection creates for itself; its mtime is
    refreshed on every MATLAB request.  Dead PIDs and over-age entries are
    removed so a killed DSH process cannot pin the shared session forever.
    """
    now = _wall_now()
    mtimes: list[float] = []
    try:
        entries = list(LEASE_DIR.iterdir())
    except OSError:
        return mtimes
    for entry in entries:
        if entry.name == LEASE_FILE.name:
            continue
        if not entry.name.endswith(".lease"):
            continue
        try:
            modified = entry.stat().st_mtime
        except OSError:
            continue
        age = max(0.0, now - modified)
        if not _process_alive(entry.stem) or (
            max_age is not None and age > max_age
        ):
            try:
                entry.unlink(missing_ok=True)
            except OSError:
                pass
            continue
        mtimes.append(modified)
    return mtimes


def _peer_launcher_active(idle_timeout: float) -> bool:
    """True when another live launcher used MATLAB inside the idle window."""
    for modified in _other_launcher_leases():
        if idle_timeout <= 0 or _wall_now() - modified <= idle_timeout:
            return True
    return False


def _peer_launcher_alive() -> bool:
    """True when another live launcher connection still exists."""
    return bool(_other_launcher_leases(max_age=LAUNCHER_LEASE_MAX_AGE_SECONDS))


def _read_text_safe(path: Path) -> str | None:
    """Read a state file without turning a concurrent delete into a crash."""
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def _live_holder_pid() -> int | None:
    """Holder PID of a shared session that is still being held, if any."""
    info = _read_json(HOLDER_INFO)
    if not info:
        return None
    try:
        pid = int(info.get("holder_pid", 0) or 0)
    except (TypeError, ValueError):
        return None
    return pid if pid > 0 and _process_alive(pid) else None


def _kill_tree(pid: int, timeout: float = 20.0) -> bool:
    """Kill one Windows process tree; best effort, never raises."""
    try:
        subprocess.run(
            ["taskkill", "/PID", str(int(pid)), "/T", "/F"],
            capture_output=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=timeout,
        )
        return True
    except (OSError, subprocess.SubprocessError, TypeError, ValueError):
        return False


def _reclaim_orphan_matlab() -> bool:
    """Force-stop a MATLAB whose holder died before it could be shut down."""
    if _live_holder_pid() is not None:
        return False
    info = _read_json(PID_FILE) or _read_json(HOLDER_INFO) or {}
    try:
        matlab_pid = int(info.get("matlab_pid", 0) or 0)
    except (TypeError, ValueError):
        return False
    if matlab_pid <= 0 or not _process_alive(matlab_pid):
        return False
    return _kill_tree(matlab_pid, timeout=15)


def _wait_for_healthy_session(timeout: float) -> bool:
    """Wait for a holder that another launcher already started."""
    deadline = _now() + timeout
    while _now() < deadline:
        if _probe_session_healthy():
            return True
        if _live_holder_pid() is None:
            # The holder vanished instead of publishing a session.
            break
        _sleep(0.25)
    _invalidate_health_cache()
    return False


def _force_stop_orphan_session() -> bool:
    """Stop a healthy MATLAB that no holder will ever shut down.

    A holder normally consumes the STOP request.  When the holder process is
    gone but MATLAB is still listening, the launcher owns the shutdown instead:
    it kills the MATLAB process tree and removes the stale state files.
    """
    if _live_holder_pid() is not None:
        return False
    details = _session_details() or {}
    try:
        matlab_pid = int(details.get("pid", 0) or 0)
    except (TypeError, ValueError):
        return False
    if matlab_pid <= 0 or not _process_alive(matlab_pid):
        return False
    if not _kill_tree(matlab_pid):
        return False
    if _process_alive(matlab_pid):
        return False
    _remove_holder_state_files(_read_gen())
    _invalidate_health_cache()
    return True


def _acquire_launcher_lock(wait_timeout: float | None = None):
    """Become the launcher owner, or fall back to reusing a healthy session.

    Returns the lock handle when this process acquired the lock.  Returns None
    when another launcher owns the lock and either a healthy shared session was
    observed (reuse it) or the wait budget expired (reuse-only mode).
    """
    deadline = _now() + (
        SESSION_WAIT_SECONDS if wait_timeout is None else wait_timeout
    )
    while True:
        handle = _try_acquire_launcher_lock()
        if handle is not None:
            return handle
        # Fresh probe: a fallback never decides from a cached admission result.
        if _probe_session_healthy():
            return None
        if _now() >= deadline:
            return None
        _sleep(LOCK_POLL_SECONDS)


def _read_gen() -> int:
    """Read the generation counter; missing/unparsable means 0."""
    try:
        value = int(GEN_FILE.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return 0
    return value if value >= 0 else 0


def _bump_gen() -> int:
    """Monotonically increment GEN_FILE while the launcher lock is held."""
    gen = _read_gen() + 1
    try:
        GEN_FILE.parent.mkdir(parents=True, exist_ok=True)
        GEN_FILE.write_text(f"{gen}\n", encoding="utf-8")
    except OSError:
        pass
    return gen


def _holder_gen() -> int:
    """Generation of this holder: spawn-time env gen, else GEN_FILE."""
    raw = os.environ.get("MATLAB_MCP_LAUNCHER_GEN", "").strip()
    if raw:
        try:
            value = int(raw)
            if value >= 0:
                return value
        except ValueError:
            pass
    return _read_gen()


def _parse_stop_gen(text: str) -> int | None:
    for token in text.split():
        if token.startswith("gen="):
            try:
                value = int(token.split("=", 1)[1])
            except ValueError:
                return None
            return value if value >= 0 else None
    return None


def _write_stop_request() -> None:
    """Write ``stop gen=<n>``; the gen is read fresh right before the write."""
    _invalidate_health_cache()
    gen = _read_gen()
    try:
        STOP_FILE.write_text(f"stop gen={gen}\n", encoding="utf-8")
    except OSError:
        pass


def _stop_request_targets(gen: int) -> bool:
    """True iff STOP exists and targets gen; stale STOPs are removed and ignored."""
    if not STOP_FILE.exists():
        return False
    try:
        text = STOP_FILE.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    if _parse_stop_gen(text) == gen:
        return True
    try:
        STOP_FILE.unlink(missing_ok=True)
    except OSError:
        pass
    return False


def _remove_holder_state_files(gen: int) -> None:
    """Remove this holder's state files; never clobber a newer generation's."""
    for path in (READY_FILE, STOP_FILE, PID_FILE, HOLDER_INFO):
        try:
            if not path.exists():
                continue
            if path == STOP_FILE:
                text = path.read_text(encoding="utf-8", errors="replace")
                if _parse_stop_gen(text) != gen:
                    continue
            elif path == READY_FILE:
                text = path.read_text(encoding="utf-8", errors="replace")
                owner = None
                for token in text.split():
                    if token.startswith("gen="):
                        try:
                            owner = int(token.split("=", 1)[1])
                        except ValueError:
                            owner = None
                if owner is not None and owner != gen:
                    continue
            else:
                data = _read_json(path)
                if data is not None and "gen" in data:
                    try:
                        owner = int(data.get("gen"))
                    except (TypeError, ValueError):
                        owner = None
                    if owner is not None and owner != gen:
                        continue
            path.unlink(missing_ok=True)
        except OSError:
            pass


def _remove_boot_status() -> None:
    """Best-effort removal of boot_status.txt; failure never masks the exit path."""
    try:
        _remove_entry(BOOT_STATUS_FILE)
    except Exception:
        pass


def _env_for_matlab() -> dict[str, str]:
    env = os.environ.copy()
    env["TEMP"] = str(TMP_DIR)
    env["TMP"] = str(TMP_DIR)
    env["WINDIR"] = env.get("WINDIR") or r"C:\Windows"
    env["MATLAB_MCP_LAUNCHER_STATE"] = str(STATE_DIR)
    env["MATLAB_MCP_LAUNCHER_GEN"] = str(_read_gen())
    return env


def _spawn_holder():
    """Spawn a detached holder; return its Popen object or None."""
    flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    breakaway = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000)
    attempts = (flags | breakaway, flags)
    for attempt in attempts:
        try:
            return subprocess.Popen(
                [sys.executable, "-u", str(Path(__file__).resolve()), "--hold"],
                cwd=str(WORKSPACE_ROOT),
                env=_env_for_matlab(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=attempt,
                close_fds=True,
            )
        except OSError:
            continue
    return None


def _spawn_server(args: list[str]):
    """Start the official MCP server process that this launcher proxies."""
    return subprocess.Popen(
        [str(SERVER_EXE), *args],
        cwd=str(WORKSPACE_ROOT),
        stdin=subprocess.PIPE,
        # The official server is a console-subsystem binary (PE subsystem 3).
        # A launcher started without a console would otherwise get a visible
        # console window for it; CREATE_NO_WINDOW keeps the plugin windowless.
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )


def _spawn_matlab(command: list[str]):
    """Start MATLAB for hold_mode with its stdin pipe owned by this holder."""
    return subprocess.Popen(
        command,
        cwd=str(WORKSPACE_ROOT),
        env=_env_for_matlab(),
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=(
            subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
        ),
    )


def _stop_holder(holder) -> None:
    _write_stop_request()
    try:
        holder.wait(timeout=HOLDER_SHUTDOWN_BUDGET)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        subprocess.run(
            ["taskkill", "/PID", str(holder.pid), "/T", "/F"],
            capture_output=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def _clear_orphan_stop() -> None:
    """Drop a STOP left behind by a holder that already exited without cleanup."""
    try:
        text = STOP_FILE.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return
    if _parse_stop_gen(text) == _read_gen():
        try:
            STOP_FILE.unlink(missing_ok=True)
        except OSError:
            pass


def _wait_for_ready(holder) -> bool:
    deadline = _now() + SESSION_WAIT_SECONDS
    while _now() < deadline:
        text = _read_text_safe(READY_FILE)
        if text is not None:
            text = text.strip()
            if text.startswith("ERROR"):
                _stop_holder(holder)
                if holder.poll() is not None:
                    _clear_orphan_stop()
                return False
            if text.startswith("READY"):
                matlab_pid = None
                for token in text.split():
                    if token.startswith("pid="):
                        try:
                            matlab_pid = int(token.split("=", 1)[1])
                        except ValueError:
                            pass
                if matlab_pid is not None:
                    details = _session_details()
                    try:
                        details_pid = int((details or {}).get("pid", 0) or 0)
                        details_port = int((details or {}).get("port", 0) or 0)
                    except (TypeError, ValueError):
                        details_pid = 0
                        details_port = 0
                    if details_pid == matlab_pid and _tcp_listening(details_port):
                        return True
        if holder.poll() is not None:
            return False
        _sleep(0.25)
    _stop_holder(holder)
    if holder.poll() is not None:
        _clear_orphan_stop()
    return False


def _request_shared_stop() -> None:
    _write_stop_request()


def _wait_for_stop_cleanup(timeout: float | None = None) -> bool:
    """Wait until the holder has finished stopping MATLAB and removed its files."""
    budget = STOP_WAIT_SECONDS if timeout is None else timeout
    deadline = _now() + budget
    while STOP_FILE.exists() and _now() < deadline:
        _sleep(0.25)
    _invalidate_health_cache()
    return not STOP_FILE.exists()


def _wait_for_previous_stop() -> None:
    if not STOP_FILE.exists():
        return
    if _live_holder_pid() is None:
        # Nobody can consume this request any more (the holder died before it
        # finished); waiting the full budget would stall every new tool call.
        _clear_orphan_stop()
        return
    _wait_for_stop_cleanup()


def ensure_shared_matlab() -> bool:
    _ensure_dirs()
    _touch_launcher_lease()
    _wait_for_previous_stop()
    # Admission fast path only (B-017).  Every path that might delete tmp or
    # stop/start MATLAB below re-probes freshly instead of trusting this.
    if _session_healthy_cached():
        return True

    if not MATLAB_EXE.is_file():
        _invalidate_health_cache()
        return False
    if not BOOT_M.is_file():
        _invalidate_health_cache()
        return False

    with _launcher_lock(PREPARE_LOCK_WAIT_SECONDS) as held:
        if not held:
            # Another launcher is moving the shared session; this one may only
            # reuse a session that is already (or about to become) healthy.
            healthy = _wait_for_healthy_session(PREPARE_LOCK_WAIT_SECONDS)
            _remember_health(healthy)
            return healthy
        # First-start / cleanup decision: fresh probe, never a cached value.
        if _probe_session_healthy():
            return True

        holder_pid = _live_holder_pid()
        if holder_pid is not None:
            # A holder already owns (or is booting) the session.  Never spawn a
            # second holder for the same generation: wait for its boot instead.
            info = _read_json(HOLDER_INFO) or {}
            try:
                holder_gen = int(info.get("gen", -1))
            except (TypeError, ValueError):
                holder_gen = -1
            if holder_gen >= 0 and holder_gen != _read_gen():
                # An abandoned generation can never consume its STOP request.
                _kill_tree(holder_pid)
                holder_pid = None

        if holder_pid is None:
            _reclaim_orphan_matlab()
            # MATLAB is not running here, so no cache file under tmp is in use.
            cleanup_tmp_if_needed()
            for stale in (READY_FILE, STOP_FILE, PID_FILE, HOLDER_INFO, BOOT_STATUS_FILE):
                try:
                    stale.unlink(missing_ok=True)
                except OSError:
                    pass
            # A new session gets a new generation; the holder inherits it through
            # the environment and stamps it into READY/PID/HOLDER and STOP ownership.
            _bump_gen()
            _invalidate_health_cache()
            holder = _spawn_holder()
            if holder is None:
                _invalidate_health_cache()
                return False
            ready = _wait_for_ready(holder)
            if ready:
                _remember_health(True)
            else:
                _invalidate_health_cache()
            return ready

    # Another launcher's holder is booting: wait outside the lock so that
    # launcher can finish publishing READY/sessionDetails.
    healthy = _wait_for_healthy_session(SESSION_WAIT_SECONDS)
    _remember_health(healthy)
    return healthy


def hold_mode() -> int:
    """Own MATLAB's stdin pipe and keep the interactive prompt alive."""
    _ensure_dirs()
    if not MATLAB_EXE.is_file():
        _write_ready_error("MATLAB executable not found")
        return 1
    try:
        staged_boot_m = _stage_boot_script()
    except OSError as exc:
        _write_ready_error(f"could not stage MATLAB boot script: {exc}")
        return 1
    boot_ref = str(staged_boot_m).replace("\\", "/")
    # MATLAB string literals escape a single quote by doubling it. The path is
    # user-configurable (dataDir/boot), so a quote in a user name must not turn
    # into a broken ``run()`` expression.
    boot_literal = boot_ref.replace("'", "''")
    command = [
        str(MATLAB_EXE),
        "-nodesktop",
        "-noDisplayDesktop",
        "-wait",
        "-r",
        f"run('{boot_literal}')",
    ]
    gen = _holder_gen()
    # matlab.exe is a console-subsystem wrapper (win64\MATLAB.exe, which it
    # launches, is GUI-subsystem). The holder is detached, so without
    # CREATE_NO_WINDOW Windows allocates a new *visible* console window for
    # matlab.exe -- the stray Windows Terminal window at DSH startup.
    # CREATE_NO_WINDOW gives it an invisible console; keep
    # CREATE_NEW_PROCESS_GROUP for the existing stdin "exit" / taskkill shutdown
    # path. Both output streams go to the null device: the plugin keeps no logs.
    proc = _spawn_matlab(command)
    try:
        HOLDER_INFO.write_text(
            json.dumps(
                {
                    "holder_pid": os.getpid(),
                    "matlab_pid": proc.pid,
                    "gen": gen,
                    "started_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                    "command": command,
                    "cwd": str(WORKSPACE_ROOT),
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
    except OSError:
        pass

    ready_written = False
    try:
        while True:
            if _stop_request_targets(gen):
                break
            ready_text = _read_text_safe(READY_FILE)
            if ready_text is not None:
                text = ready_text.strip()
                if text.startswith("ERROR"):
                    break
                if text.startswith("READY") and not ready_written:
                    ready_written = True
                    matlab_pid = None
                    for token in text.split():
                        if token.startswith("pid="):
                            try:
                                matlab_pid = int(token.split("=", 1)[1])
                            except ValueError:
                                pass
                    details = _session_details() or {}
                    info = {
                        "matlab_pid": matlab_pid,
                        "holder_pid": os.getpid(),
                        "gen": gen,
                        "started_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                        "mode": "nodesktop-interactive",
                        "command": command,
                        "cwd": str(WORKSPACE_ROOT),
                        "session_port": details.get("port"),
                    }
                    try:
                        PID_FILE.write_text(
                            json.dumps(info, ensure_ascii=False, indent=2),
                            encoding="utf-8",
                        )
                    except OSError:
                        pass
            rc = proc.poll()
            if rc is not None:
                break
            _sleep(0.25)
    finally:
        if proc.poll() is None:
            try:
                if proc.stdin is not None and not proc.stdin.closed:
                    proc.stdin.write(b"exit\n")
                    proc.stdin.flush()
                    proc.stdin.close()
            except OSError:
                pass
            try:
                proc.wait(timeout=12)
            except subprocess.TimeoutExpired:
                try:
                    subprocess.run(
                        ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                        capture_output=True,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                        timeout=20,
                    )
                except (OSError, subprocess.SubprocessError):
                    pass
        # MATLAB has exited (or was force-stopped above), so its large session
        # caches under tmp are no longer locked. Keep the finish marker until
        # cleanup is done so the launcher does not race this removal.  Only
        # bypass the fresh health gate when the process is confirmed gone.
        matlab_exited = proc.poll() is not None
        cleanup_tmp_if_needed(allow_while_running=matlab_exited)
        _remove_holder_state_files(gen)
        _remove_boot_status()
    return 0


def _write_ready_error(message: str) -> None:
    try:
        READY_FILE.write_text(f"ERROR {message}\n", encoding="utf-8")
    except OSError:
        pass


def _idle_timeout_seconds() -> float:
    raw = os.environ.get("MATLAB_MCP_IDLE_TIMEOUT_SECONDS", "").strip()
    if not raw:
        return DEFAULT_IDLE_TIMEOUT_SECONDS
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_IDLE_TIMEOUT_SECONDS
    return max(0.0, value)


def _decode_message(raw: bytes) -> dict | None:
    try:
        message = json.loads(raw.decode("utf-8", "replace"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return message if isinstance(message, dict) else None


def _matlab_exe_missing() -> bool:
    """True when no usable MATLAB executable was discovered or configured."""
    return MATLAB_EXE == _MATLAB_MISSING_SENTINEL or not MATLAB_EXE.is_file()


def _matlab_missing_error_message() -> str:
    return (
        "matlab-mcp launcher: matlab.exe was not found. "
        "Set config.matlabExe to the full path of matlab.exe "
        "(for example C:\\Program Files\\MATLAB\\R2026b\\bin\\matlab.exe), "
        "or set the MATLAB_MCP_MATLAB_EXE environment variable to that path, "
        "or add MATLAB\\bin to PATH "
        "(for example C:\\Program Files\\MATLAB\\R2026b\\bin). "
        "Then retry the tool call."
    )


def _session_error_response(message_id) -> dict:
    """Build the JSON-RPC error for a failed ensure_shared_matlab() call."""
    if _matlab_exe_missing():
        return {
            "jsonrpc": "2.0",
            "id": message_id,
            "error": {
                "code": -32603,
                "message": _matlab_missing_error_message(),
                "data": {"reason": "matlab-missing", "matlabExe": None},
            },
        }
    return {
        "jsonrpc": "2.0",
        "id": message_id,
        "error": {
            "code": -32603,
            "message": (
                "matlab-mcp launcher: could not prepare shared MATLAB session. "
                "Check the configured matlabExe and the installed MATLAB Add-Ons."
            ),
            "data": {"reason": "session-start-failed"},
        },
    }


def _prepare_for_startup(*, allow_prepare: bool = True) -> bool:
    """Probe the shared session freshly before any cleanup/removal (B-002).

    Returns whether a healthy shared session already exists.  When healthy,
    only the best-effort ephemeral error-log removal is allowed: tmp may still
    be in use by the running MATLAB session.
    """
    healthy = _probe_session_healthy()
    if healthy:
        _write_cleanup_status("matlab-running", phase="startup")
        _remove_ephemeral_logs()
    elif allow_prepare:
        _prepare_runtime_files()
    return healthy


def _log_folder_too_long() -> str | None:
    """Report a log folder the official server cannot open, or None (B-020).

    The server binds an ``AF_UNIX`` watchdog socket inside ``--log-folder``
    (``watchdog-<id>.sock``).  Windows rejects the bind once that path exceeds
    its socket-path limit, and the server then exits 1 with a generic
    "Failed to initialize MCP Server" that says nothing about the cause.
    Measured on this machine: a log folder of 80 characters still starts and
    81 no longer does, so the fixed socket-file suffix is what has to fit.

    Checking here turns a silent startup failure into an actionable message
    naming the knob to change (``dataDir``, which owns the log folder).
    """
    folder = str(MCP_LOGS_DIR)
    if len(folder) <= LOG_FOLDER_MAX_PATH:
        return None
    return (
        "log folder path is too long for the official server: "
        f"{folder} is {len(folder)} characters, the limit is "
        f"{LOG_FOLDER_MAX_PATH} (its watchdog socket must fit the Windows "
        'AF_UNIX path limit). The server would exit 1 with "Failed to '
        'initialize MCP Server". Set config.dataDir to a shorter directory so '
        f"that <dataDir>{os.sep}mcp-error-logs stays within "
        f"{LOG_FOLDER_MAX_PATH} characters."
    )


def _run_proxy(args: list[str], *, can_prepare: bool = True) -> int:
    _ensure_dirs()
    _touch_launcher_lease()
    if can_prepare:
        # Startup cleanup is a short critical section, not a process lifetime
        # ownership claim: a second DSH process can still start the server and
        # serve MCP immediately.
        with _launcher_lock(PREPARE_LOCK_WAIT_SECONDS) as held:
            _prepare_for_startup(allow_prepare=held)
    else:
        _prepare_for_startup(allow_prepare=False)
    try:
        MCP_LOGS_DIR.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    idle_timeout = _idle_timeout_seconds()
    too_long = _log_folder_too_long()
    if too_long is not None:
        _remove_launcher_lease()
        _remove_ephemeral_logs()
        sys.stderr.write(f"matlab-mcp launcher: {too_long}\n")
        sys.stderr.flush()
        return 1
    try:
        proc = _spawn_server(args)
    except OSError as exc:
        _remove_launcher_lease()
        _remove_ephemeral_logs()
        sys.stderr.write(f"matlab-mcp launcher: failed to start server: {exc}\n")
        sys.stderr.flush()
        return 1

    state_lock = threading.Lock()
    lifecycle_lock = threading.Lock()
    output_lock = threading.Lock()
    server_exited = threading.Event()
    idle_stop_event = threading.Event()
    state = {
        "active": False,
        "last_activity": _now(),
        "in_flight": set(),
        "shutting_down": False,
        "stop_timed_out": False,
    }

    def write_to_client(raw: bytes) -> None:
        with output_lock:
            try:
                sys.stdout.buffer.write(raw)
                sys.stdout.buffer.flush()
            except OSError:
                pass

    def pump_server_stdout() -> None:
        try:
            assert proc.stdout is not None
            while True:
                raw = proc.stdout.readline()
                if not raw:
                    break
                message = _decode_message(raw)
                if (
                    isinstance(message, dict)
                    and "id" in message
                    and ("result" in message or "error" in message)
                ):
                    message_id = message.get("id")
                    with state_lock:
                        state["in_flight"].discard(message_id)
                        state["last_activity"] = _now()
                    _touch_launcher_lease()
                write_to_client(raw)
        except Exception:
            pass
        finally:
            server_exited.set()

    def idle_monitor() -> None:
        while not idle_stop_event.wait(0.5):
            now = _now()
            with state_lock:
                if (
                    state["shutting_down"]
                    or not state["active"]
                    or state["in_flight"]
                    or now - state["last_activity"] < idle_timeout
                ):
                    continue
            with lifecycle_lock:
                with _launcher_lock() as held:
                    if not held:
                        continue
                    with state_lock:
                        if (
                            state["shutting_down"]
                            or not state["active"]
                            or state["in_flight"]
                        ):
                            continue
                        idle_for = _now() - state["last_activity"]
                        if idle_for < idle_timeout:
                            continue
                    # A peer launcher that is actively using the shared session
                    # keeps it alive: only this launcher's idle timer is not
                    # evidence that MATLAB is unused.
                    if _peer_launcher_active(idle_timeout):
                        with state_lock:
                            state["last_activity"] = _now()
                        continue
                    with state_lock:
                        state["active"] = False
                    _request_shared_stop()
                    if _wait_for_stop_cleanup():
                        # Normally the holder already cleaned tmp before removing
                        # STOP_FILE. This repeat covers an abnormal holder exit.
                        cleanup_tmp_if_needed()
                    elif _force_stop_orphan_session():
                        cleanup_tmp_if_needed()
                        _write_cleanup_status(
                            "orphan-stopped",
                            phase="idle_monitor",
                        )
                    else:
                        # Timed out: MATLAB may still be running. Never touch tmp
                        # here; record the reason and let the next startup retry.
                        with state_lock:
                            state["stop_timed_out"] = True
                        _write_cleanup_status(
                            "stop-timeout",
                            phase="idle_monitor",
                            waited_seconds=STOP_WAIT_SECONDS,
                        )

    client_lines: "queue.Queue[bytes | None]" = queue.Queue()

    def read_client_stdin() -> None:
        try:
            for raw in iter(sys.stdin.buffer.readline, b""):
                client_lines.put(raw)
        except Exception:
            pass
        finally:
            client_lines.put(None)

    # If a previous launcher was killed while MATLAB was running, arm the idle
    # timer so that leftover shared session can also be reclaimed.
    if _probe_session_healthy():
        with state_lock:
            state["active"] = True
            state["last_activity"] = _now()

    threading.Thread(
        target=pump_server_stdout, name="mcp-stdout", daemon=True
    ).start()
    if idle_timeout > 0:
        threading.Thread(target=idle_monitor, name="matlab-idle", daemon=True).start()
    threading.Thread(target=read_client_stdin, name="mcp-stdin", daemon=True).start()

    try:
        while True:
            try:
                raw = client_lines.get(timeout=0.5)
            except queue.Empty:
                if server_exited.is_set():
                    break
                continue
            if raw is None:
                break

            message = _decode_message(raw)
            message_dict = message if isinstance(message, dict) else {}
            method = message_dict.get("method")
            message_id = message_dict.get("id")

            if method in MATLAB_REQUEST_METHODS:
                _touch_launcher_lease()
                with state_lock:
                    state["last_activity"] = _now()
                    if message_id is not None:
                        state["in_flight"].add(message_id)
                try:
                    with lifecycle_lock:
                        ready = ensure_shared_matlab()
                except Exception:
                    # A state-file race or an unexpected probe failure must not
                    # take down a proxy that also serves non-MATLAB tools.
                    _invalidate_health_cache()
                    ready = False
                if ready:
                    _touch_launcher_lease()
                    with state_lock:
                        state["active"] = True
                        state["stop_timed_out"] = False
                        state["last_activity"] = _now()
                else:
                    with state_lock:
                        state["in_flight"].discard(message_id)
                        state["last_activity"] = _now()
                    if message_id is not None:
                        error = _session_error_response(message_id)
                        write_to_client((json.dumps(error) + "\n").encode("utf-8"))
                    continue
            elif method == "notifications/cancelled":
                params = message_dict.get("params")
                if isinstance(params, dict) and "requestId" in params:
                    with state_lock:
                        state["in_flight"].discard(params.get("requestId"))
                        state["last_activity"] = _now()

            try:
                assert proc.stdin is not None
                proc.stdin.write(raw)
                proc.stdin.flush()
            except OSError:
                break
            if server_exited.is_set():
                break
    except KeyboardInterrupt:
        pass
    finally:
        idle_stop_event.set()
        with state_lock:
            state["shutting_down"] = True
            state["active"] = False
            stop_timed_out = state["stop_timed_out"]
        # Every launcher withdraws its lease and, if it turns out to be the last
        # connection still alive, releases the shared session.  The decision is
        # made under the launcher lock after removing this connection's lease, so
        # two launchers exiting together cannot both see a peer and both skip the
        # stop; a connection that never touched MATLAB still cleans up after the
        # launcher that started it has already gone.
        with lifecycle_lock:
            with _launcher_lock(EXIT_LOCK_WAIT_SECONDS) as held:
                if held:
                    _remove_launcher_lease()
                if not held:
                    _write_cleanup_status(
                        "stop-busy",
                        phase="main-exit",
                        waited_seconds=EXIT_LOCK_WAIT_SECONDS,
                    )
                elif not _probe_session_healthy() and _live_holder_pid() is None:
                    pass  # nothing is running; keep the shared state untouched
                elif stop_timed_out:
                    # The idle monitor already spent STOP_WAIT_SECONDS on this
                    # session and recorded why cleanup was skipped; do not
                    # repeat the same wait or overwrite that record.
                    pass
                elif _peer_launcher_alive():
                    # Another DSH connection is still open: closing this one
                    # must not discard the shared workspace.
                    pass
                else:
                    _request_shared_stop()
                    if _wait_for_stop_cleanup(timeout=MAIN_EXIT_STOP_BUDGET):
                        cleanup_tmp_if_needed()
                    elif _force_stop_orphan_session():
                        cleanup_tmp_if_needed()
                        _write_cleanup_status(
                            "orphan-stopped",
                            phase="main-exit",
                        )
                    else:
                        _write_cleanup_status(
                            "stop-timeout",
                            phase="main-exit",
                            waited_seconds=MAIN_EXIT_STOP_BUDGET,
                        )
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except OSError:
            pass
        rc = proc.poll()
        if rc is None:
            try:
                rc = proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                try:
                    proc.terminate()
                except OSError:
                    pass
                try:
                    rc = proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    rc = proc.wait()
        _remove_ephemeral_logs()
    return rc


def _exit_without_finalizing(code: int) -> None:
    """Leave without CPython's interpreter finalisation (B-019).

    The proxy's daemon stdin reader sits blocked in
    ``sys.stdin.buffer.readline`` for the whole life of the connection.  When
    the server dies and the main loop ends, finalisation tries to acquire the
    buffer lock that reader still holds, aborts with ``_enter_buffered_busy``
    and the process exits 0xC0000005 -- the server's real code is lost, and a
    crashed server can look like success.  Waking a read blocked on a pipe has
    no portable answer, so skip finalisation: flush what the client must see
    and exit with the real code.

    Called from ``main`` itself, not only from the ``__main__`` guard, so any
    entry point (including the test runner that imports this module and calls
    ``main``) gets the same guarantee.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except (OSError, ValueError, AttributeError):
            pass
    os._exit(code)


def main() -> int:
    args = sys.argv[1:]
    if args == ["--hold"]:
        return hold_mode()
    if not SERVER_EXE.is_file():
        sys.stderr.write(f"matlab-mcp launcher: server not found: {SERVER_EXE}\n")
        return 1

    try:
        code = _run_proxy(args)
    finally:
        _remove_launcher_lease()
    # The proxy left its daemon stdin reader blocked; finalising here would
    # abort with 0xC0000005 and swallow `code` (B-019).  This is inside main()
    # so every entry point gets it, then the `__main__` guard below keeps the
    # plain `--hold` path on normal shutdown.
    _exit_without_finalizing(code)


if __name__ == "__main__":
    raise SystemExit(main())
