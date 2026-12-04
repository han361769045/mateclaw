#!/usr/bin/env python3
"""Package the independent GSCM Adapter and its locked Node dependencies."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile


ADAPTER = Path(__file__).resolve().parents[2] / "integrations/gscm-rfq"


def portable_entry(info):
    path = Path(info.name)
    if ".bin" in path.parts or path.name in {".modules.yaml", ".pnpm-workspace-state-v1.json"}:
        return None
    if info.issym() and (Path(info.linkname).is_absolute() or ".." in Path(info.linkname).parts):
        raise ValueError(f"Unexpected symlink: {info.name}")
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return info


def build(output, offline):
    config = json.loads((ADAPTER / "package.json").read_text())
    command = ["corepack", config["packageManager"]] if shutil.which("corepack") else ["pnpm"]
    version = subprocess.check_output([*command, "--version"], cwd=ADAPTER, text=True).strip()
    if config["packageManager"] != f"pnpm@{version}":
        raise ValueError("Install the pnpm release specified in the adapter's package.json")

    dest = output.resolve()
    if dest.exists():
        raise ValueError("Choose a new output directory")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="gscm-adapter-", dir=dest.parent) as temporary:
        work = Path(temporary)
        runtime = work / "gscm-rfq"
        runtime.mkdir()
        for source in sorted(ADAPTER.glob("*.mjs")):
            if not source.name.endswith(".test.mjs"):
                shutil.copyfile(source, runtime / source.name)
        for name in ("quote-workbook.py", "package.json", "pnpm-lock.yaml", "README.md", "personal.env.example"):
            shutil.copyfile(ADAPTER / name, runtime / name)

        install = [*command, "install", "--frozen-lockfile", "--prod", "--ignore-scripts",
                   "--config.node-linker=hoisted"]
        if offline:
            install.append("--offline")
        subprocess.run(install, cwd=runtime, check=True)
        result = work / "output"
        result.mkdir()
        bundle = result / f"gscm-rfq-adapter-{config['version']}.tgz"
        with tarfile.open(bundle, "w:gz") as archive:
            archive.add(runtime, arcname=runtime.name, filter=portable_entry)
        with bundle.open("rb") as archive:
            digest = hashlib.file_digest(archive, "sha256").hexdigest()
        (result / (bundle.name + ".sha256")).write_text(f"{digest}  {bundle.name}\n", encoding="utf-8")
        result.rename(dest)
    print(dest / bundle.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="New output directory")
    parser.add_argument("--offline", action="store_true", help="Use pnpm's populated local store")
    args = parser.parse_args()
    try:
        build(args.output, args.offline)
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
