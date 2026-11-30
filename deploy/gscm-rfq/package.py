#!/usr/bin/env python3
"""Build the GSCM offline upgrade from a source checkout and two executable JARs."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ADAPTER = ROOT / "integrations/gscm-rfq"
DEPLOY = HERE.parent


def sha256(path):
    with path.open("rb") as source:
        h = hashlib.sha256()
        for block in iter(lambda: source.read(1024 * 1024), b""):
            h.update(block)
        return h.hexdigest()


def portable_entry(info):
    # pnpm's command shims and install metadata carry build-host paths. The
    # workstation executes node cli.mjs and uses the packages' JS entry points.
    path = Path(info.name)
    if ".bin" in path.parts or path.name in {".modules.yaml", ".pnpm-workspace-state-v1.json"}:
        return None
    if info.issym() and (Path(info.linkname).is_absolute() or ".." in Path(info.linkname).parts):
        raise ValueError(f"Unexpected symlink: {info.name}")
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return info


def write_adapter(release, work, version, offline):
    runtime = work / "gscm-rfq"
    runtime.mkdir()
    inputs = sorted([*ADAPTER.glob("*.mjs"),
                     *(ADAPTER / name for name in ("package.json", "pnpm-lock.yaml", "README.md"))])
    archive = release / f"gscm-rfq-adapter-{version}.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as source_zip:
        for source in inputs:
            source_zip.write(source, f"gscm-rfq/{source.name}")
            if not source.name.endswith(".test.mjs"):
                shutil.copyfile(source, runtime / source.name)
    install = ["pnpm", "install", "--frozen-lockfile", "--prod", "--ignore-scripts",
               "--config.node-linker=hoisted"]
    if offline:
        install.append("--offline")
    subprocess.run(install, cwd=runtime, check=True)
    with tarfile.open(release / f"gscm-rfq-runtime-{version}.tgz", "w:gz") as archive:
        archive.add(runtime, arcname=runtime.name, filter=portable_entry)


def build(args):
    config = json.loads((ADAPTER / "package.json").read_text())
    version = config["version"]
    if f"gscm-rfq-runtime-{version}.tgz" not in (DEPLOY / "gscm-rfq-stage.sh").read_text():
        raise ValueError("Stage script expects a different adapter version")
    pnpm_version = subprocess.check_output(["pnpm", "--version"], cwd=ADAPTER, text=True).strip()
    if config["packageManager"] != "pnpm@" + pnpm_version:
        raise ValueError("Install the pnpm release specified in the adapter's package.json")
    dest = args.output.resolve()
    if dest.exists():
        raise ValueError("Choose a new output directory")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="gscm-build-", dir=dest.parent) as tmp:
        work = Path(tmp)
        result = work / "output"
        release = result / f"gscm-rfq-{version}"
        release.mkdir(parents=True)
        write_adapter(release, work, version, args.offline)
        for name in ("gscm-rfq-activate.sh", "gscm-rfq-stage.sh", "gscm-rfq.compose.yml"):
            shutil.copy2(DEPLOY / name, release / name)
        for name in ("离线发布说明.md", "jar_patch.py"):
            shutil.copy2(HERE / name, release / name)
        manual = ROOT / "mateclaw-server/src/main/resources/docs/zh/gscm-rfq-workflow.md"
        shutil.copyfile(manual, release / "询报价工作台操作与部署手册.md")
        tool = [sys.executable, str(release / "jar_patch.py")]
        patch = release / "mateclaw-rfq.patch"
        subprocess.run([*tool, "build", args.base_jar, args.new_jar, patch], check=True)
        restored = work / "restored.jar"
        subprocess.run([*tool, "apply", args.base_jar, patch, restored], check=True)
        if sha256(restored) != sha256(args.new_jar):
            raise ValueError("Restored JAR differs from the build input")
        manifest = "".join(f"{sha256(p)}  {p.name}\n" for p in sorted(release.iterdir()))
        (release / "SHA256SUMS").write_text(manifest, encoding="utf-8")
        bundle = result / f"mateclaw-gscm-rfq-{version}-linux-amd64.tgz"
        with tarfile.open(bundle, "w:gz") as archive:
            archive.add(release, arcname=release.name, filter=portable_entry)
        (result / (bundle.name + ".sha256")).write_text(f"{sha256(bundle)}  {bundle.name}\n")
        result.rename(dest)
        print(dest / bundle.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-jar", required=True, type=Path,
                        help="Exact /app/app.jar from the installed base image")
    parser.add_argument("--new-jar", required=True, type=Path,
                        help="New executable JAR including the built UI")
    parser.add_argument("--output", required=True, type=Path, help="New output directory")
    parser.add_argument("--offline", action="store_true", help="Use pnpm's populated local store")
    try:
        build(parser.parse_args())
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
