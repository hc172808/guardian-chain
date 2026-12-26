#!/usr/bin/env python3
"""Regression tests for independent node install attempts."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
INSTALLER = ROOT / "public" / "scripts" / "install-all-nodes.sh"
ROOT_GUARD = '[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)."; exit 1; }'


def make_fixture(root: Path) -> tuple[Path, Path, dict[str, str]]:
    scripts = root / "scripts"
    scripts.mkdir(parents=True)
    installer_text = INSTALLER.read_text()
    if ROOT_GUARD not in installer_text:
        raise RuntimeError("Installer root guard changed; update the isolated fixture")
    (scripts / "install-all-nodes.sh").write_text(
        installer_text.replace(ROOT_GUARD, ": # bypass root-only guard in isolated mock test")
    )
    (scripts / "node-profile.sh").write_text("# test dependency\n")
    shutil.copy(
        ROOT / "public/scripts/node-source-preflight.sh",
        scripts / "node-source-preflight.sh",
    )
    (scripts / "node-network.sh").write_text(
        "node_network_resolve_p2p_host() {\n"
        "  GYDS_P2P_ADVERTISE_HOST=\"${GYDS_P2P_ADVERTISE_HOST:-203.0.113.10}\"\n"
        "  export GYDS_P2P_ADVERTISE_HOST\n"
        "}\n"
        "node_network_allow_p2p_tcp() { :; }\n"
    )
    (scripts / "install-fullnode.sh").write_text(
        "#!/usr/bin/env bash\n"
        "printf 'MOCK_ROLE=%s\\n' \"${NODE_ROLE:-missing}\"\n"
        "if [[ \"${NODE_ROLE:-}\" == full && \"${FAIL_FULL:-0}\" == 1 ]]; then exit 7; fi\n"
        "exit 0\n"
    )
    (scripts / "install-rpcnode.sh").write_text(
        "#!/usr/bin/env bash\n"
        "printf 'MOCK_ROLE=rpc\\n'\n"
        "exit 0\n"
    )
    (scripts / "install-bootnode.sh").write_text("echo MOCK_ROLE=bootnode\n")
    (scripts / "install-litenode.sh").write_text("echo MOCK_ROLE=litenode\n")
    (scripts / "register-local-nodes.sh").write_text("exit 0\n")

    source = root / "public/blockchain-go"
    (source / "cmd/bootnode").mkdir(parents=True)
    (source / "go.mod").write_text("module chaincore\n")
    (source / "cmd/bootnode/main.go").write_text("package main\n")
    modules = {
        "fullnode": "github.com/gydschain/fullnode",
        "rpcnode": "github.com/gydschain/rpcnode",
        "litenode": "github.com/gydschain/litenode",
    }
    for role, module in modules.items():
        source_dir = root / "node-fixes" / role
        source_dir.mkdir(parents=True)
        (source_dir / "go.mod").write_text(f"module {module}\n")
        (source_dir / "main.go").write_text("package main\n")
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(root),
        "USER": os.environ.get("USER", "tester"),
        "PROJECT_ROOT": str(root),
        "SRC_DIR": str(source),
        "REPO_URL": "https://invalid.example/test-source.git",
        "GYDS_GENESIS_HASH": "0x" + "1" * 64,
    }
    return scripts / "install-all-nodes.sh", source, env


def run_case(script: Path, env: dict[str, str], *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(script), *args],
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        check=False,
    )


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="node-installer-regression-") as temp:
        base = Path(temp)

        script, _, env = make_fixture(base / "failed-role")
        env["FAIL_FULL"] = "1"
        result = run_case(script, env, "--fullnode", "--rpc")
        if result.returncode != 1 or "MOCK_ROLE=full" not in result.stdout or "MOCK_ROLE=rpc" not in result.stdout:
            print("FAIL: a failed fullnode did not allow the RPC install to run")
            print(result.stdout)
            return 1
        if "Failed node roles:" not in result.stdout or "gyds-rpcnode (RPC mode, port 8547)" not in result.stdout:
            print("FAIL: partial installation summary did not report failed and successful roles")
            print(result.stdout)
            return 1

        # Missing lite-node peer settings are added later (Admin -> Server
        # Config or .env): the lite node waits, the rest installs, exit 0.
        all_script, source, all_env = make_fixture(base / "pending-roles")
        all_env.pop("GYDS_BOOTSTRAP_NODES", None)
        all_env.pop("GYDS_ALLOWED_NODES", None)
        result = run_case(all_script, all_env, "--all")
        if result.returncode != 0 or "MOCK_ROLE=full" not in result.stdout or "MOCK_ROLE=bootnode" not in result.stdout:
            print("FAIL: all-mode did not finish the ready node roles while the lite node waits for settings")
            print(result.stdout)
            return 1
        if "trusted bootstrap peers or approved node IDs missing" not in result.stdout or "Waiting for network settings" not in result.stdout:
            print("FAIL: lite node missing trusted peers was not reported as waiting")
            print(result.stdout)
            return 1
        if "MOCK_ROLE=litenode" in result.stdout:
            print("FAIL: lite node ran without its peer settings")
            print(result.stdout)
            return 1
        if "gyds-fullnode" not in result.stdout:
            print("FAIL: successful fullnode was not included in the summary")
            print(result.stdout)
            return 1

        # Without a genesis hash the bootnode waits too; the full node still installs.
        nohash_script, _, nohash_env = make_fixture(base / "pending-bootnode")
        nohash_env.pop("GYDS_GENESIS_HASH", None)
        result = run_case(nohash_script, nohash_env, "--all")
        if result.returncode != 0 or "MOCK_ROLE=bootnode" in result.stdout or "MOCK_ROLE=full" not in result.stdout:
            print("FAIL: bootnode without a genesis hash did not wait while the full node installed")
            print(result.stdout)
            return 1

        # Only waiting roles selected: nothing to do yet, but not an error.
        lite_script, _, lite_env = make_fixture(base / "only-lite")
        result = run_case(lite_script, lite_env, "--litenode")
        if result.returncode != 0 or "waiting for network settings" not in result.stdout:
            print("FAIL: a lite-only install without settings was treated as a failure")
            print(result.stdout)
            return 1

        missing_script, _, missing_env = make_fixture(base / "missing-source")
        (Path(missing_env["PROJECT_ROOT"]) / "node-fixes/fullnode/go.mod").unlink()
        result = run_case(missing_script, missing_env, "--all")
        if result.returncode == 0 or "Source preflight failed for fullnode" not in result.stdout:
            print("FAIL: missing fullnode source was not rejected by preflight")
            print(result.stdout)
            return 1
        if "MOCK_ROLE=" in result.stdout:
            print("FAIL: a node installer ran despite a missing selected source")
            print(result.stdout)
            return 1

    print("PASS: source preflight blocks partial installs; ready roles continue; roles without settings wait")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
