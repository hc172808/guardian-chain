#!/usr/bin/env python3
"""Exercise the master installer with fake child scripts, never system services."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gyds-install-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.events = self.root / "events"
        installer = (ROOT / "install.sh").read_text()
        installer = installer.replace(
            '[[ $EUID -eq 0 ]] || { err "Run as root:  sudo bash install.sh $*"; exit 1; }',
            "# root check omitted from the isolated test copy only",
        )
        (self.root / "install.sh").write_text(installer)
        (self.root / "scripts").mkdir()
        (self.root / "public/scripts").mkdir(parents=True)
        shutil.copy(
            ROOT / "public/scripts/node-source-preflight.sh",
            self.root / "public/scripts/node-source-preflight.sh",
        )
        shutil.copy(
            ROOT / "public/scripts/apt-helpers.sh",
            self.root / "public/scripts/apt-helpers.sh",
        )
        for role, module in {
            "fullnode": "github.com/gydschain/fullnode",
            "rpcnode": "github.com/gydschain/rpcnode",
            "litenode": "github.com/gydschain/litenode",
            "validatornode": "github.com/gydschain/validatornode",
            "genesis": "github.com/gydschain/genesis",
        }.items():
            source = self.root / "node-fixes" / role
            source.mkdir(parents=True, exist_ok=True)
            (source / "go.mod").write_text(f"module {module}\n")
            (source / "main.go").write_text("package main\n")
        bootnode_source = self.root / "public/blockchain-go"
        (bootnode_source / "cmd/bootnode").mkdir(parents=True)
        (bootnode_source / "go.mod").write_text("module chaincore\n")
        (bootnode_source / "cmd/bootnode/main.go").write_text("package main\n")
        self.env = {**os.environ, "NONINTERACTIVE": "1", "EVENTS": str(self.events)}
        # Prevent an installed command from bypassing our redeploy fixture.
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for name in ("bash", "cat", "dirname", "date", "grep", "sed", "uname",
                     "mkdir", "chmod", "mv", "tr", "od"):
            source = shutil.which(name)
            if source:
                (self.bin / name).symlink_to(source)
        self.env["PATH"] = str(self.bin)

    def stub(self, name, status=0):
        folder = "scripts" if name == "requirements.sh" else "public/scripts"
        (self.root / folder / name).write_text(
            '#!/usr/bin/env bash\nprintf "%s|%s|%s\\n" "${0##*/}" '
            '"${NONINTERACTIVE:-unset}" "$*" >> "$EVENTS"\n'
            f'exit {status}\n'
        )

    def stub_credentials(self):
        (self.root / "public/scripts/install-credentials.sh").write_text(
            'gyds_load_or_create_credentials() {\n'
            '  printf "install-credentials.sh|%s|%s\\n" "${NONINTERACTIVE:-unset}" "$1" >> "$EVENTS"\n'
            '  GYDS_CREDENTIALS_FILE="${GYDS_CREDENTIALS_FILE:-${EVENTS}.credentials}"\n'
            '  printf "fixture-only\\n" > "$GYDS_CREDENTIALS_FILE"\n'
            '}\n'
            'gyds_record_node_keys() { :; }\n'
        )

    def use_real_credentials(self):
        (self.root / "public/scripts/install-credentials.sh").write_text(
            (ROOT / "public/scripts/install-credentials.sh").read_text()
        )

    def credential_values(self, path):
        values = {}
        for line in path.read_text().splitlines():
            if "=" in line and not line.startswith("#"):
                key, value = line.split("=", 1)
                values[key] = value
        return values

    def stub_dashboard_credential_receiver(self):
        # deploy-dashboard.sh stub that records what install.sh exported.
        (self.root / "public/scripts/deploy-dashboard.sh").write_text(
            '#!/usr/bin/env bash\n'
            'printf "deploy-dashboard.sh|%s|%s|%s|%s|%s\\n" '
            '"${#FOUNDER_PASSWORD}" "${#ADMIN_PASSWORD}" "${#SESSION_SECRET}" '
            '"${#PG_PASS}" "${NONINTERACTIVE:-unset}" >> "$EVENTS"\n'
        )

    def run_install(self, *args, env=None):
        return subprocess.run(
            [shutil.which("bash"), str(self.root / "install.sh"), *args],
            env={**self.env, **(env or {})}, stdin=subprocess.DEVNULL,
            capture_output=True, text=True, timeout=10,
        )

    def assert_no_children(self):
        self.assertFalse(self.events.exists())

    def test_unknown_flag_rejected(self):
        result = self.run_install("--dashbord")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Unknown flag", result.stderr)
        self.assert_no_children()

    def test_conflicting_modes_rejected(self):
        result = self.run_install("--dashboard", "--all")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("only one", result.stderr)
        self.assert_no_children()

    def test_mode_required_without_terminal(self):
        result = self.run_install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("No mode", result.stderr)
        self.assert_no_children()

    def test_interactive_mode_rejects_closed_stdin(self):
        result = self.run_install("--dashboard", env={"NONINTERACTIVE": "0"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("No interactive terminal", result.stderr)
        self.assert_no_children()

    def test_invalid_noninteractive_value_rejected(self):
        result = self.run_install("--dashboard", env={"NONINTERACTIVE": "yes"})
        self.assertNotEqual(result.returncode, 0)
        self.assert_no_children()

    def test_options_forwarded_individually(self):
        self.stub("requirements.sh")
        result = self.run_install("--requirements", "--no-go", "--no-docker")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events.read_text(), "requirements.sh|1|--no-go --no-docker\n")

    def test_mode_flags_not_forwarded(self):
        self.stub("requirements.sh")
        result = self.run_install("--requirements", "--noninteractive")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events.read_text(), "requirements.sh|1|\n")

    def test_options_rejected_for_wrong_mode(self):
        result = self.run_install("--dashboard", "--pg-client-only")
        self.assertNotEqual(result.returncode, 0)
        self.assert_no_children()

    def test_dashboard_dependency_preflight(self):
        self.stub("requirements.sh")
        result = self.run_install("--dashboard")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("deploy-dashboard.sh", result.stderr)
        self.assert_no_children()

    def test_dashboard_runs_both_children(self):
        self.stub("requirements.sh")
        self.stub("deploy-dashboard.sh")
        self.stub("env-file.sh")
        self.stub_credentials()
        result = self.run_install("--dashboard")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events.read_text().splitlines(), [
            "install-credentials.sh|1|dashboard",
            "requirements.sh|1|--minimal", "deploy-dashboard.sh|1|"
        ])

    def test_dashboard_generates_credentials_and_exports_them(self):
        self.stub("requirements.sh")
        self.stub("env-file.sh")
        self.stub_dashboard_credential_receiver()
        self.use_real_credentials()
        creds = self.root / "generated-creds.env"
        app_dir = self.root / "app"
        app_dir.mkdir()
        result = self.run_install("--dashboard", "--noninteractive", env={
            "GYDS_CREDENTIALS_FILE": str(creds),
            "APP_DIR": str(app_dir),
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(creds.stat().st_mode & 0o777, 0o600)
        values = self.credential_values(creds)
        self.assertEqual(values["FOUNDER_USERNAME"], "founder")
        self.assertEqual(values["ADMIN_USERNAME"], "admin")
        self.assertEqual(len(values["FOUNDER_PASSWORD"]), 24)
        self.assertEqual(len(values["ADMIN_PASSWORD"]), 24)
        self.assertNotEqual(values["FOUNDER_PASSWORD"], values["ADMIN_PASSWORD"])
        self.assertEqual(len(values["SESSION_SECRET"]), 64)
        self.assertEqual(values["PG_USER"], "gydschain")
        self.assertEqual(values["PG_DBNAME"], "gydschain")
        self.assertEqual(len(values["PG_PASS"]), 32)
        self.assertEqual(len(values["PGADMIN_PASSWORD"]), 20)
        self.assertEqual(len(values["WALLET_ENCRYPTION_KEY"]), 64)
        self.assertEqual(self.events.read_text().splitlines(), [
            "requirements.sh|1|--minimal",
            "deploy-dashboard.sh|24|24|64|32|1",
        ])

    def test_dashboard_reuses_generated_credentials_on_rerun(self):
        self.stub("requirements.sh")
        self.stub("deploy-dashboard.sh")
        self.stub("env-file.sh")
        self.use_real_credentials()
        creds = self.root / "reused-creds.env"
        app_dir = self.root / "app"
        app_dir.mkdir()
        env = {"GYDS_CREDENTIALS_FILE": str(creds), "APP_DIR": str(app_dir)}
        first = self.run_install("--dashboard", "--noninteractive", env=env)
        self.assertEqual(first.returncode, 0, first.stderr)
        first_values = self.credential_values(creds)
        second = self.run_install("--dashboard", "--noninteractive", env=env)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.credential_values(creds), first_values)

    def test_credentials_reuse_deployed_dashboard_env(self):
        self.stub("requirements.sh")
        self.stub("deploy-dashboard.sh")
        self.stub("env-file.sh")
        self.use_real_credentials()
        app_dir = self.root / "app"
        app_dir.mkdir()
        (app_dir / ".env").write_text(
            "FOUNDER_PASSWORD=ExistingFounderPass123\n"
            "ADMIN_PASSWORD=ExistingAdminPass4567\n"
            "SESSION_SECRET=" + "a" * 64 + "\n"
            "DATABASE_URL=postgresql://gydschain:ExistingDbPass789@localhost/gydschain\n"
        )
        creds = self.root / "deployed-creds.env"
        result = self.run_install("--dashboard", "--noninteractive", env={
            "GYDS_CREDENTIALS_FILE": str(creds),
            "APP_DIR": str(app_dir),
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        values = self.credential_values(creds)
        self.assertEqual(values["FOUNDER_PASSWORD"], "ExistingFounderPass123")
        self.assertEqual(values["ADMIN_PASSWORD"], "ExistingAdminPass4567")
        self.assertEqual(values["SESSION_SECRET"], "a" * 64)
        self.assertEqual(values["PG_PASS"], "ExistingDbPass789")
        self.assertEqual(len(values["WALLET_ENCRYPTION_KEY"]), 64)

    def test_node_receives_unattended_setting(self):
        self.stub("requirements.sh")
        self.stub("node-network.sh")
        self.stub("node-profile.sh")
        self.stub("install-fullnode.sh")
        self.stub_credentials()
        result = self.run_install("--fullnode", "--noninteractive", env={"NONINTERACTIVE": "0"})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events.read_text().splitlines(), [
            "install-credentials.sh|1|fullnode", "requirements.sh|1|--no-docker", "install-fullnode.sh|1|"
        ])

    def test_all_preflight_before_any_child(self):
        self.stub("requirements.sh")
        self.stub("deploy-dashboard.sh")
        self.stub("env-file.sh")
        result = self.run_install("--all")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("install-all-nodes.sh", result.stderr)
        self.assert_no_children()

    def test_all_missing_child_installer_fails_before_any_child(self):
        for script in (
            "requirements.sh", "deploy-dashboard.sh", "env-file.sh", "install-all-nodes.sh",
            "install-bootnode.sh", "install-fullnode.sh", "node-network.sh", "node-profile.sh",
        ):
            self.stub(script)
        result = self.run_install("--all", env={
            "GYDS_GENESIS_HASH": "0x" + "1" * 64,
            "GYDS_BOOTSTRAP_NODES": "enode://node@203.0.113.10:30303",
            "GYDS_ALLOWED_NODES": "approved-node-id",
        })
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Script not found: install-litenode.sh", result.stderr)
        self.assert_no_children()

    def test_individual_node_missing_source_fails_before_requirements(self):
        self.stub("requirements.sh")
        self.stub("node-network.sh")
        self.stub("node-profile.sh")
        self.stub("install-fullnode.sh")
        self.stub_credentials()
        shutil.rmtree(self.root / "node-fixes/fullnode")
        result = self.run_install("--fullnode")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Source preflight failed for fullnode", result.stderr)
        self.assert_no_children()
        self.assertFalse(Path(f"{self.events}.credentials").exists())

    def test_all_missing_node_source_fails_before_credentials_or_children(self):
        for script in ("requirements.sh", "deploy-dashboard.sh", "env-file.sh", "install-all-nodes.sh", "install-bootnode.sh", "install-fullnode.sh", "install-litenode.sh", "node-network.sh", "node-profile.sh"):
            self.stub(script)
        self.stub_credentials()
        shutil.rmtree(self.root / "node-fixes/litenode")
        result = self.run_install("--all", env={
            "GYDS_GENESIS_HASH": "0x" + "1" * 64,
            "GYDS_BOOTSTRAP_NODES": "enode://node@203.0.113.10:30303",
            "GYDS_ALLOWED_NODES": "approved-node-id",
        })
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Source preflight failed for litenode", result.stderr)
        self.assert_no_children()
        self.assertFalse(Path(f"{self.events}.credentials").exists())

    def test_all_runs_credentials_dashboard_and_nodes_in_order(self):
        for script in ("requirements.sh", "deploy-dashboard.sh", "env-file.sh", "install-all-nodes.sh", "install-bootnode.sh", "install-fullnode.sh", "install-litenode.sh", "node-network.sh", "node-profile.sh"):
            self.stub(script)
        self.stub_credentials()
        result = self.run_install("--all", env={
            "GYDS_GENESIS_HASH": "0x" + "1" * 64,
            "GYDS_BOOTSTRAP_NODES": "enode://node@203.0.113.10:30303",
            "GYDS_ALLOWED_NODES": "approved-node-id",
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events.read_text().splitlines(), [
            "install-credentials.sh|1|all",
            "requirements.sh|1|",
            "deploy-dashboard.sh|1|",
            "install-all-nodes.sh|1|--all",
        ])

    def test_all_missing_network_settings_warn_and_install_ready_roles(self):
        for script in ("requirements.sh", "deploy-dashboard.sh", "env-file.sh", "install-all-nodes.sh", "install-bootnode.sh", "install-fullnode.sh", "install-litenode.sh", "node-network.sh", "node-profile.sh"):
            self.stub(script)
        self.stub_credentials()
        result = self.run_install("--all", env={
            "GYDS_GENESIS_HASH": "",
            "GYDS_BOOTSTRAP_NODES": "",
            "GYDS_ALLOWED_NODES": "",
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        output = result.stdout + result.stderr
        self.assertIn("are not set yet, so the nodes that need them will wait", output)
        self.assertIn("GYDS_GENESIS_HASH", output)
        self.assertIn("GYDS_BOOTSTRAP_NODES", output)
        self.assertIn("GYDS_ALLOWED_NODES", output)
        self.assertEqual(self.events.read_text().splitlines(), [
            "install-credentials.sh|1|all",
            "requirements.sh|1|",
            "deploy-dashboard.sh|1|",
            "install-all-nodes.sh|1|--all",
        ])

    def test_child_failure_stops_success_notice(self):
        self.stub("requirements.sh", status=17)
        self.stub("deploy-dashboard.sh")
        self.stub("env-file.sh")
        self.stub_credentials()
        result = self.run_install("--dashboard")
        self.assertEqual(result.returncode, 17)
        self.assertIn("Installation failed during dashboard", result.stderr)
        self.assertNotIn("Installation complete", result.stdout)
        self.assertEqual(
            self.events.read_text(),
            "install-credentials.sh|1|dashboard\nrequirements.sh|1|--minimal\n",
        )

    def test_redeploy_flag_is_supported(self):
        self.stub("gyds-update.sh")
        result = self.run_install("--redeploy")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events.read_text(), "gyds-update.sh|1|\n")

    # ── Regression tests: install.sh / install-credentials.sh fixes ──────────
    LITE_NET = {
        "GYDS_BOOTSTRAP_NODES": "enode://node@203.0.113.10:30303",
        "GYDS_ALLOWED_NODES": "approved-node-id",
    }

    def test_leftover_credentials_file_does_not_crash_dashboard(self):
        for script in ("requirements.sh", "deploy-dashboard.sh", "env-file.sh"):
            self.stub(script)
        self.use_real_credentials()
        creds = self.root / "creds.env"
        creds.write_text("X=1\n")
        result = self.run_install("--dashboard", env={"GYDS_CREDENTIALS_FILE": str(creds)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("command not found", result.stderr)
        self.assertEqual(len(self.credential_values(creds)["FOUNDER_PASSWORD"]), 24)

    def test_node_installer_failure_prints_failure_notice(self):
        for script in ("requirements.sh", "node-network.sh", "node-profile.sh"):
            self.stub(script)
        self.stub("install-fullnode.sh", status=9)
        self.stub_credentials()
        result = self.run_install("--fullnode")
        self.assertEqual(result.returncode, 9)
        self.assertIn("Installation failed during fullnode", result.stderr)

    def test_litenode_without_peer_settings_waits_and_continues(self):
        for script in ("requirements.sh", "node-network.sh", "node-profile.sh", "install-litenode.sh", "install-all-nodes.sh"):
            self.stub(script)
        self.stub_credentials()
        result = self.run_install("--litenode")
        self.assertEqual(result.returncode, 0, result.stderr)
        output = result.stdout + result.stderr
        self.assertIn("GYDS_BOOTSTRAP_NODES", output)
        self.assertIn("GYDS_ALLOWED_NODES", output)
        self.assertEqual(self.events.read_text().splitlines(), [
            "install-credentials.sh|1|litenode",
            "requirements.sh|1|--no-docker --no-wireguard",
            "install-all-nodes.sh|1|--litenode",
        ])

    def test_litenode_with_peer_settings_runs(self):
        for script in ("requirements.sh", "node-network.sh", "node-profile.sh", "install-litenode.sh", "install-all-nodes.sh"):
            self.stub(script)
        self.stub_credentials()
        result = self.run_install("--litenode", env=self.LITE_NET)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events.read_text().splitlines(), [
            "install-credentials.sh|1|litenode",
            "requirements.sh|1|--no-docker --no-wireguard",
            "install-all-nodes.sh|1|--litenode",
        ])

    def test_litenode_requires_multi_node_installer(self):
        for script in ("requirements.sh", "node-network.sh", "node-profile.sh", "install-litenode.sh"):
            self.stub(script)
        result = self.run_install("--litenode", env=self.LITE_NET)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Script not found: install-all-nodes.sh", result.stderr)
        self.assert_no_children()

    def test_generated_passwords_have_exact_length(self):
        helper = ROOT / "public/scripts/install-credentials.sh"
        creds = self.root / "real-creds.env"
        command = (
            'set -euo pipefail; source "$1"; GYDS_CREDENTIALS_FILE="$2"; '
            'gyds_load_or_create_credentials test; '
            'echo "${#FOUNDER_PASSWORD} ${#ADMIN_PASSWORD} ${#SESSION_SECRET} ${#PG_PASS} ${#PGADMIN_PASSWORD}"'
        )
        for _ in range(20):
            creds.unlink(missing_ok=True)
            result = subprocess.run(
                [shutil.which("bash"), "-c", command, "creds-test", str(helper), str(creds)],
                capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.split(), ["24", "24", "64", "32", "20"])
        self.assertEqual(creds.stat().st_mode & 0o777, 0o600)

    def test_credentials_generate_without_openssl(self):
        helper = ROOT / "public/scripts/install-credentials.sh"
        creds = self.root / "no-openssl-creds.env"
        tools = self.root / "tools-without-openssl"
        tools.mkdir()
        for name in ("dirname", "date", "mkdir", "chmod", "mv", "tr", "od", "grep"):
            path = shutil.which(name)
            if path:
                (tools / name).symlink_to(path)
        command = (
            'set -euo pipefail; source "$1"; GYDS_CREDENTIALS_FILE="$2"; '
            'gyds_load_or_create_credentials test; '
            'echo "${#FOUNDER_PASSWORD} ${#ADMIN_PASSWORD} ${#SESSION_SECRET} ${#PG_PASS} ${#PGADMIN_PASSWORD}"'
        )
        result = subprocess.run(
            [shutil.which("bash"), "-c", command, "creds-test", str(helper), str(creds)],
            env={"PATH": str(tools), "HOME": str(self.root), "APP_DIR": str(self.root / "no-app")},
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.split(), ["24", "24", "64", "32", "20"])
        self.assertEqual(creds.stat().st_mode & 0o777, 0o600)

    def test_credentials_helper_preserves_process_umask(self):
        helper = ROOT / "public/scripts/install-credentials.sh"
        creds = self.root / "umask-creds.env"
        command = (
            'set -euo pipefail; umask 022; source "$1"; '
            'GYDS_CREDENTIALS_FILE="$2"; gyds_load_or_create_credentials test; '
            'umask; stat -c %a "$2"'
        )
        result = subprocess.run(
            [shutil.which("bash"), "-c", command, "creds-umask", str(helper), str(creds)],
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.split(), ["0022", "600"])

    def test_dashboard_exports_node_scripts_source_to_deploy(self):
        self.stub("requirements.sh")
        self.stub("env-file.sh")
        self.stub("deploy-dashboard.sh")
        self.stub_credentials()
        result = self.run_install(
            "--dashboard", "--noninteractive", "--node-scripts", "hc172808/gyds-explorer",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Node scripts source: hc172808/gyds-explorer", result.stdout)

    def test_dashboard_passes_node_scripts_env_to_deploy(self):
        self.stub("requirements.sh")
        self.stub("env-file.sh")
        (self.root / "public/scripts/deploy-dashboard.sh").write_text(
            '#!/usr/bin/env bash\n'
            'printf "deploy-dashboard.sh|%s\\n" "${GYDS_NODE_SCRIPTS_URL:-unset}" >> "$EVENTS"\n'
        )
        self.stub_credentials()
        result = self.run_install(
            "--dashboard", "--noninteractive", "--node-scripts", "hc172808/gyds-explorer",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("deploy-dashboard.sh|hc172808/gyds-explorer", self.events.read_text())

    def test_saved_node_scripts_source_is_loaded(self):
        self.stub("requirements.sh")
        self.stub("env-file.sh")
        (self.root / "public/scripts/deploy-dashboard.sh").write_text(
            '#!/usr/bin/env bash\n'
            'printf "deploy-dashboard.sh|%s\\n" "${GYDS_NODE_SCRIPTS_URL:-unset}" >> "$EVENTS"\n'
        )
        self.stub_credentials()
        app = self.root / "app"
        app.mkdir()
        (app / "gyds-config.env").write_text("GYDS_NODE_SCRIPTS_URL=hc172808/gyds-explorer\n")
        result = self.run_install("--dashboard", "--noninteractive", env={"APP_DIR": str(app)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("deploy-dashboard.sh|hc172808/gyds-explorer", self.events.read_text())

    def test_invalid_node_scripts_source_rejected(self):
        result = self.run_install("--dashboard", "--node-scripts", "bad source;rm")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--node-scripts", result.stderr)
        self.assert_no_children()

    def test_node_scripts_option_requires_value(self):
        result = self.run_install("--dashboard", "--node-scripts")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("requires a value", result.stderr)
        self.assert_no_children()

    def test_env_helpers_copy_and_merge_without_overwriting_existing_values(self):
        helper = ROOT / "public/scripts/env-file.sh"
        example = self.root / ".env.example"
        env_file = self.root / ".env"
        example.write_text("NODE_ENV=production\nPORT=5001\nDATABASE_URL=\n")
        env_file.write_text(
            "DATABASE_URL=postgresql://preserved@localhost/gyds\n"
            "CUSTOM_SETTING=keep-me\n"
        )
        command = """
set -euo pipefail
source "$1"
env_file_initialize "$2" "$3"
env_file_merge_missing "$2" "$3"
env_file_set "$2" APP_URL "$4"
env_file_load_unset "$2"
[[ "$DATABASE_URL" == "postgresql://preserved@localhost/gyds" ]]
[[ "$NODE_ENV" == "production" ]]
[[ "$PORT" == "5001" ]]
"""
        result = subprocess.run(
            [
                shutil.which("bash"), "-c", command, "env-file-test",
                str(helper), str(env_file), str(example),
                "https://example.invalid/path?x=a&y=b#fragment",
            ],
            env={"PATH": "/usr/bin:/bin"},
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        merged = env_file.read_text()
        self.assertIn("DATABASE_URL=postgresql://preserved@localhost/gyds", merged)
        self.assertIn("CUSTOM_SETTING=keep-me", merged)
        self.assertIn("APP_URL=https://example.invalid/path?x=a&y=b#fragment", merged)
        self.assertEqual(env_file.stat().st_mode & 0o777, 0o600)

    def test_env_helper_copies_example_only_when_env_is_missing(self):
        helper = ROOT / "public/scripts/env-file.sh"
        example = self.root / ".env.example"
        env_file = self.root / ".env"
        example.write_text("NODE_ENV=production\n")
        result = subprocess.run(
            [
                shutil.which("bash"), "-c",
                'set -euo pipefail; source "$1"; env_file_initialize "$2" "$3"',
                "env-file-test", str(helper), str(env_file), str(example),
            ],
            env={"PATH": "/usr/bin:/bin"},
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(env_file.read_text(), "NODE_ENV=production\n")
        self.assertEqual(env_file.stat().st_mode & 0o777, 0o600)

    def test_migration_safety_checker_protects_user_identity(self):
        checker = ROOT / "public/scripts/check-migration-identity-safety.py"
        migration = self.root / "candidate.sql"

        migration.write_text("-- UPDATE users SET password_hash = 'demo';\nALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;\n")
        safe = subprocess.run(
            [shutil.which("python3"), str(checker), str(migration)],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(safe.returncode, 0, safe.stderr)

        migration.write_text("UPDATE public.\"users\"\nSET \"username\" = 'renamed';\n")
        username_update = subprocess.run(
            [shutil.which("python3"), str(checker), str(migration)],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(username_update.returncode, 1)

        migration.write_text(
            "INSERT INTO users (username, password_hash) VALUES ('admin', 'new') "
            "ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash;\n"
        )
        password_update = subprocess.run(
            [shutil.which("python3"), str(checker), str(migration)],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(password_update.returncode, 1)

        migration.write_text(
            "MERGE INTO public.users AS current USING staged_users AS staged "
            "ON current.id = staged.id WHEN MATCHED THEN UPDATE SET username = staged.username;\n"
        )
        merge_update = subprocess.run(
            [shutil.which("python3"), str(checker), str(migration)],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(merge_update.returncode, 1)

    def test_postgres_client_only_helpers_and_hidden_credentials(self):
        # Use existing fake psql so the branch never installs any packages.
        (self.bin / "apt-get").write_text('#!/usr/bin/env bash\nexit 0\n')
        (self.bin / "psql").write_text('#!/usr/bin/env bash\nexit 0\n')
        (self.bin / "apt-get").chmod(0o700)
        (self.bin / "psql").chmod(0o700)
        requirements = self.root / "requirements.sh"
        requirements_source = (ROOT / "scripts/requirements.sh").read_text()
        requirements_source = requirements_source.replace(
            '[[ $EUID -eq 0 ]] || { err "Run as root:  sudo bash $0 $*"; exit 1; }',
            "# root check omitted from the isolated test copy only",
        )
        # Sandbox may be Nix rather than a supported deployment OS. Keep this
        # fixture independent of the host while exercising the real helper order.
        os_release = self.root / "os-release"
        os_release.write_text('ID=ubuntu\nVERSION_ID="22.04"\n')
        requirements_source = requirements_source.replace('/etc/os-release', str(os_release))
        requirements.write_text(requirements_source)
        result = subprocess.run(
            [shutil.which("bash"), str(requirements), "--pg-client-only"],
            env={**self.env, "DATABASE_URL": "postgresql://fixture:fake-secret@localhost/test"},
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Connection OK", result.stdout)
        self.assertNotIn("fake-secret", result.stdout + result.stderr)
        self.assertNotIn("command not found", result.stderr)

    def test_fullnode_nginx_rate_limit_zone_is_not_inside_server_block(self):
        fullnode = (ROOT / "public/scripts/install-fullnode.sh").read_text()
        deploy = (ROOT / "public/scripts/deploy-dashboard.sh").read_text()

        self.assertIn("/etc/nginx/conf.d/gyds-fullnode-ratelimit.conf", fullnode)
        self.assertIn("zone=gyds_fullnode_rpc_limit", fullnode)
        self.assertIn("limit_req zone=gyds_fullnode_rpc_limit", fullnode)

        site_marker = 'cat > "$NGINX_SITE" <<EOF'
        self.assertIn(site_marker, fullnode)
        site_template = fullnode.split(site_marker, 1)[1].split("\nEOF", 1)[0]
        self.assertNotIn("limit_req_zone", site_template)
        self.assertIn("server_name ${RPC_DOMAIN};", site_template)

        self.assertIn('SUBDOMAIN="${SUBDOMAIN-app}"', deploy)
        self.assertIn('GYDS_RPC_DOMAIN="${GYDS_RPC_DOMAIN:-rpc.${DOMAIN}}"', deploy)
        self.assertIn('echo "GYDS_RPC_DOMAIN=${GYDS_RPC_DOMAIN}"', deploy)


if __name__ == "__main__":
    unittest.main()
