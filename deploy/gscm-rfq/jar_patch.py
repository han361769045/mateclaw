#!/usr/bin/env python3
"""Build and apply byte-exact JAR updates using unchanged ZIP compressed payloads."""
import argparse
import collections
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import zipfile

BLOCK = 1024 * 1024
FORMAT = "mateclaw-jar-delta-v1"


def digest_file(file):
    file.seek(0)
    digest = hashlib.sha256()
    for buf in iter(lambda: file.read(BLOCK), b""):
        digest.update(buf)
    return digest.hexdigest()


def walk_zip(file):
    with zipfile.ZipFile(file) as archive:
        entries = sorted(archive.infolist(), key=lambda entry: entry.header_offset)
        last = 0
        for entry in entries:
            if entry.header_offset < last:
                raise ValueError("overlapping ZIP entries")
            file.seek(entry.header_offset)
            header = file.read(30)
            if len(header) != 30 or header[:4] != b"PK\x03\x04":
                raise ValueError("invalid ZIP local header")
            name_size, extra_size = struct.unpack_from("<HH", header, 26)
            start = entry.header_offset + 30 + name_size + extra_size
            last = start + entry.compress_size
            if last > archive.start_dir:
                raise ValueError("invalid ZIP compressed size")
            yield ((entry.CRC, entry.file_size, entry.compress_size, entry.compress_type),
                   entry.filename, start, entry.compress_size)


def equal_slice(a, b, left, right, length):
    a.seek(left)
    b.seek(right)
    while length:
        size = min(BLOCK, length)
        first = a.read(size)
        if len(first) != size or first != b.read(size):
            return False
        length -= size
    return True


def transfer(src, dest, length, digest=None):
    while length:
        buf = src.read(min(BLOCK, length))
        if not buf:
            raise ValueError("unexpected end of input")
        dest.write(buf)
        if digest is not None:
            digest.update(buf)
        length -= len(buf)


def check_paths(output, inputs):
    if any(output.resolve() == p.resolve() for p in inputs):
        raise ValueError("output must be distinct from inputs")


def build(base, new, output):
    check_paths(output, [base, new])
    with base.open("rb") as old, new.open("rb") as target:
        base_hash = digest_file(old)
        new_hash = digest_file(target)
        index = collections.defaultdict(list)
        for signature, name, position, length in walk_zip(old):
            if length >= 64:
                index[signature].append((name, position))
        plan = []
        cursor = 0
        copied_bytes = 0
        target_size = os.fstat(target.fileno()).st_size
        with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
            patch_path = Path(tmp) / "patch.tmp"
            with zipfile.ZipFile(patch_path, "w", compression=zipfile.ZIP_DEFLATED,
                                 compresslevel=6, allowZip64=True) as patch:
                with patch.open("literals", "w", force_zip64=True) as literals:
                    def literal(start, count):
                        if count:
                            target.seek(start)
                            transfer(target, literals, count)
                            plan.append(["new", count])
                    for signature, name, position, length in walk_zip(target):
                        candidates = index.get(signature, ())
                        # Matching metadata shortlists candidates. Copy only byte-identical
                        # compressed data; even a change of deflater requires a literal.
                        candidates = sorted(candidates, key=lambda item: item[0] != name)
                        for _, old_position in candidates:
                            if equal_slice(old, target, old_position, position, length):
                                literal(cursor, position - cursor)
                                plan.append(["base", old_position, length])
                                copied_bytes += length
                                cursor = position + length
                                break
                    literal(cursor, target_size - cursor)
                manifest = dict(format=FORMAT, base_sha256=base_hash, new_sha256=new_hash,
                                new_size=target_size, plan=plan)
                patch.writestr("manifest.json", json.dumps(manifest, separators=(",", ":")))
            os.replace(patch_path, output)
        print(json.dumps(dict(base_sha256=base_hash, new_sha256=new_hash, new_size=target_size,
                              reused_bytes=copied_bytes, patch_bytes=output.stat().st_size)))


def apply(base, patch_path, output):
    check_paths(output, [base, patch_path])
    with base.open("rb") as old, zipfile.ZipFile(patch_path) as patch:
        if sorted(patch.namelist()) != ["literals", "manifest.json"]:
            raise ValueError("invalid patch entries")
        manifest = json.loads(patch.read("manifest.json"))
        if manifest["format"] != FORMAT or digest_file(old) != manifest["base_sha256"]:
            raise ValueError("base SHA-256 mismatch or unrecognized patch")
        old_size = os.fstat(old.fileno()).st_size
        target_size = manifest["new_size"]
        if type(target_size) is not int or target_size < 0:
            raise ValueError("invalid target size")
        digest = hashlib.sha256()
        written = 0
        with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
            temp = Path(tmp) / "new.jar"
            with temp.open("xb") as out, patch.open("literals") as literals:
                for op in manifest["plan"]:
                    if not isinstance(op, list) or len(op) < 2:
                        raise ValueError("invalid operation")
                    length = op[-1]
                    if type(length) is not int or length <= 0 or written + length > target_size:
                        raise ValueError("invalid output segment")
                    if op[0] == "base" and len(op) == 3:
                        offset = op[1]
                        if type(offset) is not int or offset < 0 or offset + length > old_size:
                            raise ValueError("invalid base segment")
                        old.seek(offset)
                        source = old
                    elif op[0] == "new" and len(op) == 2:
                        source = literals
                    else:
                        raise ValueError("unknown operation")
                    transfer(source, out, length, digest)
                    written += length
                if literals.read(1):
                    raise ValueError("trailing literal bytes")
                out.flush()
                os.fsync(out.fileno())
            if written != target_size or digest.hexdigest() != manifest["new_sha256"]:
                raise ValueError("reconstructed JAR failed size/SHA-256 checks")
            os.replace(temp, output)
        print(json.dumps(dict(new_sha256=digest.hexdigest(), new_size=written)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cmds = parser.add_subparsers(dest="action", required=True)
    for name, second in [("build", "new"), ("apply", "patch")]:
        sub = cmds.add_parser(name)
        for item in ["base", second, "output"]:
            sub.add_argument(item, type=Path)
    args = parser.parse_args()
    if args.action == "build":
        build(args.base, args.new, args.output)
    else:
        apply(args.base, args.patch, args.output)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, zipfile.BadZipFile) as exc:
        sys.exit(str(exc))
