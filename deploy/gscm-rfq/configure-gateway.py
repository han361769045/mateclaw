#!/usr/bin/env python3
"""Generate independent Docker services for a validated sales binding registry."""

import argparse
import hashlib
import json
import os
import re
import secrets
from pathlib import Path
from urllib.parse import urlsplit


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def validate(config):
    origin = config["loginOrigin"]
    url = urlsplit(origin)
    if url.scheme != "https" or not url.hostname or origin != f"https://{url.hostname.lower()}":
        raise ValueError("loginOrigin must be an HTTPS origin without a port or path")
    if not matches(r"[a-zA-Z0-9_.-]{1,128}", config["mateclawNetwork"]):
        raise ValueError("invalid MateClaw Docker network")
    if not matches(r"[a-zA-Z0-9_.-]{1,128}", config["audience"]):
        raise ValueError("invalid JWT audience")
    if not matches(r"[A-Za-z0-9_-]{32,128}", config["gatewaySecret"]):
        raise ValueError("invalid MCP gateway secret")
    sales = config["sales"]
    if not isinstance(sales, list) or not 1 <= len(sales) <= 100:
        raise ValueError("sales must contain 1 to 100 bindings")
    owners, identifiers, proofs = set(), set(), set()
    for sale in sales:
        owner = sale["owner"]
        if not matches(r"[0-9]{1,20}", owner) or owner in owners:
            raise ValueError("each MateClaw owner must be a distinct numeric ID string")
        owners.add(owner)
        if "proof" in sale:
            proof = sale["proof"]
            if not matches(r"[a-f0-9]{32}:[a-f0-9]{24}", proof) or proof in proofs or {"tenantId", "id"} & sale.keys():
                raise ValueError("invalid or duplicate legacy GSCM fingerprint")
            proofs.add(proof)
        else:
            pair = (sale["tenantId"], sale["id"])
            if not all(matches(r"[0-9]{1,64}", item) for item in pair) or pair in identifiers:
                raise ValueError("each GSCM binding must be a distinct numeric tenant and user pair")
            identifiers.add(pair)
    # Historical enrollment used one salt, so distinct fingerprints are comparable.
    salts = {proof.split(":")[0] for proof in proofs}
    if len(salts) > 1:
        raise ValueError("use one historical salt or explicit tenant and account IDs")
    for salt in salts:
        for pair in identifiers:
            encoded = json.dumps(["pair", *pair], separators=(",", ":"))
            digest = hashlib.sha256(f"gscm-id-check:{salt}:{encoded}".encode()).hexdigest()[:24]
            if f"{salt}:{digest}" in proofs:
                raise ValueError("GSCM account is already bound to another MateClaw owner")


def create_bundle(config, destination, public_key, previous):
    validate(config)
    image = "gscm-adapter:0.7.0"
    base_env = {"GSCM_HTTP_HOST": "0.0.0.0", "GSCM_HTTP_PORT": "8765", "GSCM_AUDIENCE": config["audience"],
                "GSCM_PUBLIC_KEY_FILE": "/etc/gscm/mateclaw-public.pem"}
    key_mount = "./mateclaw-public.pem:/etc/gscm/mateclaw-public.pem:ro"
    health = ["CMD", "node", "-e", "fetch('http://127.0.0.1:8765/mcp',{signal:AbortSignal.timeout(1500)})"
              ".then(r=>{if(r.status!==401)process.exitCode=1}).catch(()=>{process.exitCode=1})"]

    def service(environment, volumes, networks):
        return {"image": image, "restart": "unless-stopped", "init": True, "environment": base_env | environment,
                "volumes": volumes, "networks": networks, "healthcheck": {"test": health, "interval": "15s",
                "timeout": "3s", "start_period": "6s"}}

    rows, services, volumes = [], {}, {}
    for sale in config["sales"]:
        owner = sale["owner"]
        # Stable service and volume names survive adding or removing another binding.
        name = "seller-" + hashlib.sha256(owner.encode()).hexdigest()[:20]
        binding = {"GSCM_PERSONAL_IDENTITY_PROOF": sale["proof"]} if "proof" in sale else {
            "GSCM_PERSONAL_TENANT_ID": sale["tenantId"], "GSCM_PERSONAL_ACCOUNT_ID": sale["id"]}
        profile = name + "-" + hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest()[:16]
        old = previous.get(owner, {})
        worker_secret = old.get("secret") if old.get("profile") == profile else secrets.token_hex(32)
        if not matches(r"[A-Za-z0-9_-]{32,128}", worker_secret):
            raise ValueError("invalid previous worker registry")
        environment = binding | {"GSCM_PERSONAL_OWNER": owner, "GSCM_HTTP_SECRET": worker_secret,
                                  "GSCM_DESKTOP_ENABLED": "true", "GSCM_PROFILE_DIR": "/var/lib/gscm-adapter",
                                  "TINI_KILL_PROCESS_GROUP": "1"}
        services[name] = service(environment, [key_mount, f"{profile}:/var/lib/gscm-adapter"], ["workers"])
        services[name]["shm_size"] = "256m"
        services[name]["command"] = ["cli.mjs", "personal-mcp-http"]
        volumes[profile] = {}
        rows.append({"owner": owner, "secret": worker_secret, "endpoint": f"http://{name}:8765/mcp", "profile": profile})

    gateway = service({"GSCM_HTTP_SECRET": config["gatewaySecret"], "GSCM_WORKERS_FILE": "/etc/gscm/workers.json",
                       "GSCM_LOGIN_ORIGIN": config["loginOrigin"], "GSCM_WEB_HOST": "0.0.0.0"},
                      [key_mount, "./workers.json:/etc/gscm/workers.json:ro"], ["mateclaw", "workers"])
    gateway.update({"entrypoint": ["node"], "command": ["cli.mjs", "sales-gateway"],
                    "ports": ["127.0.0.1:18765:8766"]})
    services["gscm-web-gateway"] = gateway
    compose = {"services": services, "volumes": volumes, "networks": {
        "mateclaw": {"external": True, "name": config["mateclawNetwork"]}, "workers": {}}}

    # The host directory protects credentials. The unprivileged gateway user needs
    # read access to its own mounted worker registry inside the isolated container.
    os.umask(0o077)
    destination.mkdir(mode=0o700)
    (destination / "compose.json").write_text(json.dumps(compose, indent=2) + "\n")
    (destination / "workers.json").write_text(json.dumps(rows, indent=2) + "\n")
    (destination / "workers.json").chmod(0o644)
    (destination / "mateclaw-public.pem").write_bytes(public_key.read_bytes())
    (destination / "mateclaw-public.pem").chmod(0o644)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("settings", type=Path)
    parser.add_argument("public_key", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--previous", type=Path, help="private workers.json from the existing deployment")
    args = parser.parse_args()
    try:
        previous = {item["owner"]: item for item in json.loads(args.previous.read_text())} if args.previous else {}
        create_bundle(json.loads(args.settings.read_text()), args.destination, args.public_key, previous)
    except (KeyError, OSError, TypeError, ValueError) as error:
        parser.exit(1, f"GSCM configuration failed: {error}\n")
