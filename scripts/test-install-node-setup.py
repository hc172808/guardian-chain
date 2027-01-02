#!/usr/bin/env python3
"""Exercise public/scripts/install-node-setup.sh with a fake node-setup.sh."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
WRAPPER = ROOT / "public/scripts/install-node-setup.sh"


class NodeSetupWrapperTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gyds-node-setup-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.config_dir = self.root / "etc-gyds"
        self.recorded = self.root / "recorded.env"
        self.stdin_file = self.root / "stdin.txt"
        self.script = self.root / "node-setup.sh"
        self.script.write_text(
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "{\n"
            "  echo \"NODE_TYPE=${NODE_TYPE:-}\"\n"
            "  echo \"MAIN_NODE_IP=${MAIN_NODE_IP:-}\"\n"
            "  echo \"MAIN_NODE_ENODE=${MAIN_NODE_ENODE:-}\"\n"
            "  echo \"FULL_NODE_IPS=${FULL_NODE_IPS:-}\"\n"
            "  echo \"PUBLIC_RPC=${PUBLIC_RPC:-}\"\n"
            "  echo \"ADMIN_WALLET=${ADMIN_WALLET:-}\"\n"
            "  echo \"ADMIN_WALLET_LABEL=${ADMIN_WALLET_LABEL:-}\"\n"
            "  echo \"NODE_NAME=${NODE_NAME:-}\"\n"
            "  echo \"SCRIPT_DIR_ENV=${SCRIPT_DIR:-}\"\n"
            f"}} > \"{self.recorded}\"\n"
            f"cat > \"{self.stdin_file}\"\n"
            "touch \"$FAKE_NODE_SETUP_MARKER\"\n"
        )
        self.script.chmod(0o755)

    def run_wrapper(self, *args, env=None):
        base_env = {
            **os.environ,
            "NONINTERACTIVE": "1",
            "GYDS_NODE_SETUP_SCRIPT": str(self.script),
            "GYDS_NODE_SETUP_CONFIG_DIR": str(self.config_dir),
            "FAKE_NODE_SETUP_MARKER": str(self.root / "ran"),
        }
        base_env.pop("GYDS_MAIN_NODE_IP", None)
        base_env.pop("GYDS_MAIN_NODE_ENODE", None)
        base_env.pop("GYDS_FULL_NODE_IPS", None)
        base_env.pop("GYDS_GENESIS_FILE", None)
        base_env.pop("PUBLIC_RPC", None)
        base_env.pop("GYDS_PUBLIC_RPC", None)
        base_env.pop("ADMIN_WALLET", None)
        base_env.pop("GYDS_NODE_SETUP_ADMIN_WALLET", None)
        base_env.pop("VALIDATOR_ADDRESS", None)
        base_env.pop("GYDS_VALIDATOR_ADDRESS", None)
        base_env.pop("GYDS_NODE_SETUP_VALIDATOR_PASSWORD", None)
        base_env.pop("GYDS_NODE_SETUP_NAME", None)
        base_env.pop("NODE_NAME", None)
        base_env.update(env or {})
        return subprocess.run(
            [shutil.which("bash"), str(WRAPPER), *args],
            env=base_env, stdin=subprocess.DEVNULL,
            capture_output=True, text=True, timeout=20,
        )

    def write_genesis(self):
        genesis = self.root / "genesis.json"
        genesis.write_text('{"config":{"chainId":198282}}\n')
        return genesis

    def test_full_node_copies_genesis_and_streams_answers(self):
        genesis = self.write_genesis()
        result = self.run_wrapper(
            "fullnode",
            env={
                "GYDS_MAIN_NODE_IP": "10.0.0.2",
                "GYDS_GENESIS_FILE": str(genesis),
                "GYDS_NODE_SETUP_NAME": "node-full-1",
                "GYDS_PUBLIC_RPC": "yes",
            },
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("NODE_TYPE=full", self.recorded.read_text())
        self.assertIn("MAIN_NODE_IP=10.0.0.2", self.recorded.read_text())
        self.assertIn("PUBLIC_RPC=yes", self.recorded.read_text())
        self.assertIn("NODE_NAME=node-full-1", self.recorded.read_text())
        self.assertEqual((self.config_dir / "genesis.json").read_text(), genesis.read_text())
        self.assertEqual((self.config_dir / "genesis.json").stat().st_mode & 0o777, 0o600)
        # name, blank MAIN_NODE_ENODE answer
        self.assertEqual(self.stdin_file.read_text().splitlines(), ["node-full-1", ""])

    def test_lite_requires_full_node_ips_before_running(self):
        genesis = self.write_genesis()
        result = self.run_wrapper("litenode", env={"GYDS_GENESIS_FILE": str(genesis)})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FULL_NODE_IPS is required for a lite node", result.stderr)
        self.assertIn("INSTALL_MODES_GUIDE.md", result.stderr)
        self.assertFalse((self.root / "ran").exists())

    def test_non_main_node_requires_genesis_file(self):
        result = self.run_wrapper("rpc", env={"GYDS_MAIN_NODE_IP": "10.0.0.2"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("genesis.json from the MAIN node is required", result.stderr)
        self.assertIn("INSTALL_MODES_GUIDE.md", result.stderr)
        self.assertFalse((self.root / "ran").exists())

    def test_validator_generates_password_and_streams_prompt_answers(self):
        genesis = self.write_genesis()
        result = self.run_wrapper(
            "validator",
            env={"GYDS_MAIN_NODE_IP": "10.0.0.2", "GYDS_GENESIS_FILE": str(genesis)},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("NODE_TYPE=validator", self.recorded.read_text())
        self.assertIn("validator-password.txt", result.stdout)
        lines = self.stdin_file.read_text().splitlines()
        # name, MAIN_NODE_ENODE, VALIDATOR_ADDRESS, generated password
        self.assertEqual(len(lines), 4)
        self.assertGreaterEqual(len(lines[3]), 24)

    def test_main_node_streams_name_wallet_and_label_answers(self):
        result = self.run_wrapper(
            "genesis",
            env={"GYDS_NODE_SETUP_NAME": "main-1", "GYDS_NODE_SETUP_ADMIN_LABEL": "Treasury"},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("NODE_TYPE=main", self.recorded.read_text())
        self.assertIn("ADMIN_WALLET_LABEL=Treasury", self.recorded.read_text())
        self.assertEqual(self.stdin_file.read_text().splitlines(), ["main-1", "", "Treasury"])

    def test_repo_clone_writes_node_env_and_runs_node_setup(self):
        repo = self.root / "repo"
        (repo / "scripts").mkdir(parents=True)
        (repo / "node-setup.sh").write_text(
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "cat \"$(dirname \"$0\")/node.env\" > \"$CLONE_ENV_OUT\"\n"
            "cat > \"$CLONE_STDIN_OUT\"\n"
            "echo \"NODE_TYPE=${NODE_TYPE:-}\" > \"$CLONE_RAN\"\n"
        )
        (repo / "node-setup.sh").chmod(0o755)
        (repo / "scripts/node-setup-helpers.sh").write_text("# helper\n")
        # Stub only the clone operation. The sandbox Git policy forbids creating
        # repositories, and this test targets wrapper behavior rather than Git.
        fake_bin = self.root / "fake-bin"
        fake_bin.mkdir()
        fake_git = fake_bin / "git"
        fake_git.write_text(
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "[[ \"${1:-}\" == \"clone\" ]] || exit 1\n"
            "cp -R \"${@: -2:1}\" \"${@: -1}\"\n"
        )
        fake_git.chmod(0o755)
        env_out = self.root / "clone-env.txt"
        stdin_out = self.root / "clone-stdin.txt"
        ran = self.root / "clone-ran.txt"
        genesis = self.write_genesis()
        result = self.run_wrapper(
            "fullnode",
            env={
                "GYDS_NODE_SETUP_SCRIPT": "",
                "GYDS_NODE_SETUP_REPO": str(repo),
                "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}",
                "GYDS_MAIN_NODE_IP": "10.0.0.2",
                "GYDS_GENESIS_FILE": str(genesis),
                "GYDS_PUBLIC_RPC": "yes",
                "CLONE_ENV_OUT": str(env_out),
                "CLONE_STDIN_OUT": str(stdin_out),
                "CLONE_RAN": str(ran),
            },
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        env_text = env_out.read_text()
        self.assertIn("NODE_TYPE=full", env_text)
        self.assertIn("MAIN_NODE_IP=10.0.0.2", env_text)
        self.assertIn("PUBLIC_RPC=yes", env_text)
        self.assertIn("NODE_TYPE=full", ran.read_text())


if __name__ == "__main__":
    unittest.main()
