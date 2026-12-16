import spaces
import atexit
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import threading
import time
import traceback
import urllib.request
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
NODE_VERSION = "v20.19.0"
NODE_DIR = Path("/tmp/node")
NODE_INTERNAL_PORT = "3000"
REQUIRED_SECRETS = ("MONGO_URI", "BOT_TOKEN", "ADMIN_ID")


def get_node_major(node_bin: str) -> int | None:
    """Return the major version number of a Node.js executable, or None."""
    try:
        res = subprocess.run(
            [node_bin, "-v"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except OSError:
        return None
    if res.returncode != 0:
        return None
    match = re.match(r"^v(\d+)", res.stdout.strip())
    return int(match.group(1)) if match else None


def _prepend_path(env: dict[str, str], bin_dir: Path) -> None:
    current = env.get("PATH", "")
    prefix = str(bin_dir)
    if current:
        parts = current.split(os.pathsep)
        if prefix not in parts:
            env["PATH"] = f"{prefix}{os.pathsep}{current}"
    else:
        env["PATH"] = prefix


def ensure_node_20(env: dict[str, str]) -> tuple[str, str]:
    """Ensure Node.js >=20 and npm exist, downloading v20 tarball to /tmp/node if needed."""
    local_node = NODE_DIR / "bin" / "node"
    local_npm = NODE_DIR / "bin" / "npm"
    if local_node.is_file() and (get_node_major(str(local_node)) or 0) >= 20:
        _prepend_path(env, local_node.parent)
        return str(local_node), str(local_npm)

    sys_node = shutil.which("node", path=env.get("PATH"))
    sys_npm = shutil.which("npm", path=env.get("PATH"))
    if sys_node and sys_npm and (get_node_major(sys_node) or 0) >= 20:
        return sys_node, sys_npm

    machine = platform.machine().lower()
    arch = "arm64" if machine in ("aarch64", "arm64") else "x64"
    archive_name = f"node-{NODE_VERSION}-linux-{arch}"
    url = f"https://nodejs.org/dist/{NODE_VERSION}/{archive_name}.tar.gz"
    tar_path = Path("/tmp/node.tar.gz")
    extract_dir = Path("/tmp/node-extract")

    print(f"[app.py] Downloading {url}...", flush=True)
    with urllib.request.urlopen(url, timeout=60) as resp, tar_path.open("wb") as out:
        shutil.copyfileobj(resp, out)

    shutil.rmtree(extract_dir, ignore_errors=True)
    extract_dir.mkdir(parents=True, exist_ok=True)
    extract_kwargs = {"filter": "tar"} if hasattr(tarfile, "tar_filter") else {}
    with tarfile.open(tar_path, "r:gz") as tf:
        tf.extractall(extract_dir, **extract_kwargs)

    extracted_root = extract_dir / archive_name
    shutil.rmtree(NODE_DIR, ignore_errors=True)
    shutil.move(str(extracted_root), str(NODE_DIR))
    tar_path.unlink(missing_ok=True)
    shutil.rmtree(extract_dir, ignore_errors=True)

    major = get_node_major(str(local_node))
    if not major or major < 20:
        raise RuntimeError(f"Downloaded Node.js check failed (version={major})")

    _prepend_path(env, local_node.parent)
    return str(local_node), str(local_npm)


def ensure_dependencies(npm_bin: str, env: dict[str, str]) -> None:
    """Install production npm dependencies if node_modules is absent."""
    if (APP_DIR / "node_modules" / "@whiskeysockets" / "baileys").is_dir():
        return
    env.setdefault("NPM_CONFIG_CACHE", "/tmp/.npm")
    print("[app.py] Installing production npm dependencies...", flush=True)
    subprocess.run(
        [npm_bin, "install", "--omit=dev"],
        cwd=APP_DIR,
        env=env,
        check=True,
    )


class NodeSupervisor:
    """Supervise the TeleWa Node.js child process with bounded restart backoff."""

    def __init__(
        self,
        env_source=None,
        node_cmd_builder=None,
        initial_backoff: float = 5.0,
        max_backoff: float = 30.0,
    ) -> None:
        self._env_source = env_source or (lambda: dict(os.environ))
        self._node_cmd_builder = node_cmd_builder
        self._initial_backoff = initial_backoff
        self._max_backoff = max_backoff

        self._status = "Starting TeleWa..."
        self._proc: subprocess.Popen | None = None
        self._stop_event = threading.Event()
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None

    def _set_status(self, text: str) -> None:
        with self._lock:
            self._status = text

    def get_status(self) -> str:
        with self._lock:
            return self._status

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(
            target=self._run_loop, name="telewa-node-supervisor", daemon=True
        )
        self._thread.start()

    def _prepare_command(self, sub_env: dict[str, str]) -> list[str]:
        if self._node_cmd_builder:
            return self._node_cmd_builder(sub_env)
        node_bin, npm_bin = ensure_node_20(sub_env)
        ensure_dependencies(npm_bin, sub_env)
        return [node_bin, "--max-old-space-size=384", "src/index.js"]

    def _run_loop(self) -> None:
        base_env = self._env_source()
        missing = [k for k in REQUIRED_SECRETS if not base_env.get(k, "").strip()]
        if missing:
            msg = f"Waiting for Space Secrets: {', '.join(missing)}"
            print(f"[app.py] {msg}", file=sys.stderr, flush=True)
            self._set_status(msg)
            return

        sub_env = dict(base_env)
        # Keep Node keep-alive server off port 7860, which Gradio owns.
        sub_env["PORT"] = NODE_INTERNAL_PORT

        try:
            cmd = self._prepare_command(sub_env)
        except Exception as exc:
            traceback.print_exc()
            self._set_status(f"Startup error: {exc}")
            return

        backoff = self._initial_backoff
        while not self._stop_event.is_set():
            started_at = time.monotonic()
            proc = subprocess.Popen(cmd, cwd=APP_DIR, env=sub_env)
            with self._lock:
                self._proc = proc
            self._set_status("TeleWa Service Running")

            rc = proc.wait()
            with self._lock:
                self._proc = None

            if self._stop_event.is_set():
                break

            uptime = time.monotonic() - started_at
            backoff = (
                self._initial_backoff
                if uptime >= 60.0
                else min(backoff, self._max_backoff)
            )
            self._set_status(
                f"TeleWa process exited ({rc}); restarting in {backoff:g}s..."
            )
            print(
                f"[app.py] Node exited with code {rc}; restarting in {backoff:g}s",
                file=sys.stderr,
                flush=True,
            )
            if self._stop_event.wait(backoff):
                break
            backoff = min(backoff * 2, self._max_backoff)

    def stop(self) -> None:
        self._stop_event.set()
        with self._lock:
            proc = self._proc
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)


@spaces.GPU
def zerogpu_healthcheck() -> str:
    """No-op ZeroGPU entry point to satisfy HF ZeroGPU startup checks."""
    return "OK"


def build_ui(supervisor: NodeSupervisor):
    """Build minimal Gradio status page so HF Spaces stays healthy on port 7860."""
    import gradio as gr

    with gr.Blocks(title="TeleWa") as demo:
        gr.Markdown("# TeleWa WhatsApp-to-Telegram Bridge")
        gr.Markdown(value=supervisor.get_status)
        _gpu_btn = gr.Button("Ping", visible=False)
        _gpu_out = gr.Textbox(visible=False)
        _gpu_btn.click(fn=zerogpu_healthcheck, outputs=_gpu_out)
    return demo


def main() -> None:
    supervisor = NodeSupervisor()
    atexit.register(supervisor.stop)

    def handle_signal(_signum, _frame):
        supervisor.stop()
        raise SystemExit(0)

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, handle_signal)

    supervisor.start()
    demo = build_ui(supervisor)
    demo.launch(server_name="0.0.0.0", server_port=7860)


if __name__ == "__main__":
    main()
