#!/usr/bin/env python3
"""Sync a dxsbiocc/phi GitHub Release to /var/www/dl/phi/releases/ with mirrors + curl resume."""
import fcntl
import hashlib
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO = os.environ.get("PHI_RELEASE_REPO", "dxsbiocc/phi")
BASE_URL = os.environ.get("PHI_MIRROR_BASE_URL", "https://dl.omicsagent.cn/phi/releases").rstrip("/")
DEST_DIR = Path(os.environ.get("PHI_MIRROR_DIR", "/var/www/dl/phi/releases"))
# Partial downloads must never be reachable through nginx, so scratch lives outside the web root.
TMP_DIR = Path(os.environ.get("PHI_MIRROR_TMP_DIR", "/home/ubuntu/phi-mirror-tmp"))
LOCK_PATH = os.environ.get("PHI_MIRROR_LOCK", "/home/ubuntu/.phi-release-sync.lock")
TOKEN = os.environ.get("GITHUB_TOKEN", "").strip()
TAG_OVERRIDE = os.environ.get("PHI_RELEASE_TAG", "").strip()
UPDATE_LATEST = os.environ.get("PHI_UPDATE_LATEST", "1").strip().lower() not in ("0", "false", "no")

_env_mirror = os.environ.get("GH_MIRROR_PREFIX")
MIRROR_PREFIXES = (
    [_env_mirror.rstrip("/") + "/"] if _env_mirror else
    (["https://gh-proxy.com/", "https://ghfast.top/", ""] if _env_mirror is None else [""])
)


def fetch_release() -> dict:
    if TAG_OVERRIDE:
        api_url = f"https://api.github.com/repos/{REPO}/releases/tags/{TAG_OVERRIDE}"
    else:
        api_url = f"https://api.github.com/repos/{REPO}/releases/latest"
    headers = {"User-Agent": "phi-release-mirror/1.0", "Accept": "application/vnd.github+json"}
    if TOKEN:
        headers["Authorization"] = f"Bearer {TOKEN}"
    req = urllib.request.Request(api_url, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def download_with_mirrors(dl_url: str, tmp: Path, expected_size: int) -> None:
    is_tty = sys.stdout.isatty()
    for prefix in MIRROR_PREFIXES:
        url = f"{prefix}{dl_url}" if prefix else dl_url
        label = prefix.rstrip("/") if prefix else "direct"
        print(f"  -> [{label}]", flush=True)
        cmd = [
            "curl", "-fSL", "-C", "-",
            "--connect-timeout", "20",
            "--speed-time", "30",
            "--speed-limit", "10240",
            "--retry", "3",
            "--retry-delay", "3",
            "-o", str(tmp),
            url,
        ]
        if not is_tty:
            cmd.insert(1, "-sS")
        res = subprocess.run(cmd)
        if res.returncode == 0 and tmp.is_file():
            actual = tmp.stat().st_size
            if expected_size <= 0 or actual == expected_size:
                return
            print(f"  -> [{label}] size mismatch ({actual} != {expected_size}), retrying...", file=sys.stderr)
            tmp.unlink(missing_ok=True)
        else:
            print(f"  -> [{label}] failed (exit {res.returncode}), trying next...", file=sys.stderr)
    raise RuntimeError(f"All download sources failed for {dl_url}")


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_checksums(tag_dir: Path) -> None:
    # Download sources are third-party proxies, so content hashes are verified before files stay published.
    sums = tag_dir / "SHA256SUMS.txt"
    if not sums.is_file():
        return
    for line in sums.read_text(encoding="utf-8").splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2:
            continue
        expected, name = parts[0], Path(parts[1].lstrip("*").strip()).name
        path = tag_dir / name
        if not path.is_file():
            continue
        actual = sha256_of(path)
        if actual.lower() != expected.lower():
            path.unlink(missing_ok=True)
            raise RuntimeError(f"Checksum mismatch for {name} ({actual} != {expected}); removed for retry")


def main() -> int:
    lock_fd = os.open(LOCK_PATH, os.O_RDWR | os.O_CREAT, 0o644)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("[skip] another sync instance is running", flush=True)
        return 0

    rel = fetch_release()
    tag = (rel.get("tag_name") or "").strip()
    if not tag:
        print("ERROR: release has no tag_name", file=sys.stderr)
        return 1
    version = tag.lstrip("v")

    tag_dir = DEST_DIR / tag
    tag_dir.mkdir(parents=True, exist_ok=True)
    TMP_DIR.mkdir(parents=True, exist_ok=True)

    manifest_assets = []
    checksums_url = None

    for asset in rel.get("assets", []):
        name = (asset.get("name") or "").strip()
        dl_url = asset.get("browser_download_url") or ""
        expected_size = int(asset.get("size") or 0)
        if not name or not dl_url:
            continue

        target = tag_dir / name
        if target.is_file() and expected_size > 0 and target.stat().st_size == expected_size:
            print(f"[skip] {name} ({expected_size / 1024 / 1024:.1f} MB)", flush=True)
        else:
            tmp = TMP_DIR / f"{tag}.{name}.part"
            print(f"[download] {name} ({expected_size / 1024 / 1024:.1f} MB)...", flush=True)
            download_with_mirrors(dl_url, tmp, expected_size)
            os.replace(tmp, target)
            os.chmod(target, 0o644)

        public_url = f"{BASE_URL}/{tag}/{name}"
        if "checksum" in name.lower() or "sha256" in name.lower():
            checksums_url = public_url
        manifest_assets.append({
            "name": name,
            "url": public_url,
            "size": target.stat().st_size,
        })

    verify_checksums(tag_dir)

    if not UPDATE_LATEST:
        print(f"[ok] synced {tag} ({len(manifest_assets)} assets); latest.json left untouched", flush=True)
        return 0

    manifest = {"version": version, "tag": tag, "assets": manifest_assets}
    if rel.get("name"):
        manifest["releaseTitle"] = rel["name"].strip()
    notes = (rel.get("body") or "").strip()
    if notes:
        manifest["releaseNotes"] = notes
    if rel.get("published_at"):
        manifest["publishedAt"] = rel["published_at"].strip()
    if checksums_url:
        manifest["checksumsUrl"] = checksums_url

    tmp_manifest = TMP_DIR / "latest.json.tmp"
    tmp_manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp_manifest, 0o644)
    os.replace(tmp_manifest, DEST_DIR / "latest.json")
    print(f"[ok] synced {tag} ({len(manifest_assets)} assets) -> {DEST_DIR / 'latest.json'}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
