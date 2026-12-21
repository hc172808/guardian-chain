#!/usr/bin/env python3
"""Create an isolated staging database, app role, and private process config.

Reads DATABASE_URL from the process environment, or parses it from APP_DIR/.env.
The script never prints connection URLs, never copies production rows, and never
modifies or drops an existing database or role. It requires exact-name confirmation.
"""

from __future__ import annotations

import argparse
import os
import re
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qsl, quote, unquote, urlsplit, urlunsplit

APP_DIR_DEFAULT = "/var/www/gydschain"
STAGING_DB_DEFAULT = "gydschain_staging"
STAGING_DB_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,62}$")
STAGING_ROLE_DEFAULT = "gydschain_staging_app"
STAGING_ROLE_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,62}$")
LIBPQ_PARAMETERS = {
    "sslmode": "PGSSLMODE",
    "sslrootcert": "PGSSLROOTCERT",
    "sslcert": "PGSSLCERT",
    "sslkey": "PGSSLKEY",
    "connect_timeout": "PGCONNECT_TIMEOUT",
    "application_name": "PGAPPNAME",
    "target_session_attrs": "PGTARGETSESSIONATTRS",
    "channel_binding": "PGCHANNELBINDING",
    "options": "PGOPTIONS",
}


def database_url_from_environment(app_dir: Path) -> str:
    value = os.environ.get("DATABASE_URL", "").strip()
    if value:
        return value

    env_file = app_dir / ".env"
    if not env_file.is_file():
        raise RuntimeError(f"DATABASE_URL is unset and {env_file} does not exist")

    for line in env_file.read_text(encoding="utf-8").splitlines():
        match = re.match(r"^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$", line)
        if not match or not match.group(1) or match.group(1).startswith("#"):
            continue
        value = match.group(1)
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if value:
            return value

    raise RuntimeError(f"DATABASE_URL was not found in {env_file}")


def parse_database_url(raw_url: str) -> dict[str, str | None]:
    try:
        parsed = urlsplit(raw_url)
        if parsed.scheme not in {"postgres", "postgresql"}:
            raise ValueError("expected a postgres:// or postgresql:// URL")
        host = parsed.hostname
        port = parsed.port or 5432
        user = unquote(parsed.username or "")
        password = unquote(parsed.password) if parsed.password is not None else None
        database = unquote(parsed.path.lstrip("/"))
        query = dict(parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True))
    except (ValueError, UnicodeError) as exc:
        raise RuntimeError(f"DATABASE_URL is invalid: {exc}") from None

    if not host or not user or not database or "/" in database:
        raise RuntimeError("DATABASE_URL must include a host, username, and database name")
    unsupported = sorted(set(query) - set(LIBPQ_PARAMETERS))
    if unsupported:
        raise RuntimeError(
            "DATABASE_URL has unsupported connection options: " + ", ".join(unsupported)
        )

    return {
        "host": host,
        "port": str(port),
        "user": user,
        "password": password,
        "database": database,
        **{LIBPQ_PARAMETERS[key]: value for key, value in query.items()},
    }


def pgpass_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace(":", "\\:")


def append_pgpass(path: str, connection: dict[str, str | None]) -> None:
    line = ":".join(
        (
            pgpass_escape(str(connection["host"])),
            pgpass_escape(str(connection["port"])),
            pgpass_escape(str(connection["database"])),
            pgpass_escape(str(connection["user"])),
            pgpass_escape(str(connection["password"])),
        )
    )
    with open(path, "a", encoding="utf-8") as pgpass_file:
        pgpass_file.write(line + "\n")
    os.chmod(path, 0o600)


def build_staging_url(raw_url: str, staging_db: str, staging_user: str, password: str) -> str:
    parsed = urlsplit(raw_url)
    authority = parsed.netloc.rsplit("@", 1)[-1]
    netloc = f"{quote(staging_user, safe='')}:{quote(password, safe='')}@{authority}"
    return urlunsplit((parsed.scheme, netloc, f"/{quote(staging_db, safe='')}", parsed.query, ""))


def write_private_file(path: Path, content: str, app_env_file: Path) -> None:
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        if os.geteuid() == 0:
            owner_source = app_env_file if app_env_file.is_file() else app_env_file.parent
            if owner_source.exists():
                owner = owner_source.stat()
                os.fchown(descriptor, owner.st_uid, owner.st_gid)
        with os.fdopen(descriptor, "w", encoding="utf-8") as env_file:
            env_file.write(content)
    except Exception:
        path.unlink(missing_ok=True)
        raise


def connection_environment(connection: dict[str, str | None], pgpass_path: str | None) -> dict[str, str]:

    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith("PG") and key != "DATABASE_URL"
    }
    for key in ("host", "port", "user", "database"):
        env[f"PG{key.upper()}"] = str(connection[key])
    for key, value in connection.items():
        if key.startswith("PG") and value is not None:
            env[key] = value
    if pgpass_path:
        env["PGPASSFILE"] = pgpass_path
    return env


def run(command: list[str], env: dict[str, str], *, stdout=None) -> str:
    result = subprocess.run(
        command,
        env=env,
        check=True,
        text=True,
        stdout=stdout if stdout is not None else subprocess.PIPE,
        stderr=None,
    )
    return result.stdout.strip() if result.stdout is not None else ""


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Create a new schema-only staging database without touching production data."
    )
    parser.add_argument("--app-dir", default=APP_DIR_DEFAULT, help="App directory containing .env")
    parser.add_argument("--staging-db", default=STAGING_DB_DEFAULT, help="New database name")
    parser.add_argument(
        "--staging-role", default=STAGING_ROLE_DEFAULT,
        help="New least-privilege login role that owns only the staging database",
    )
    parser.add_argument("--staging-port", type=int, default=5002, help="Port for the staging app process")
    parser.add_argument(
        "--staging-env-file", help="New private env file (default: APP_DIR/.env.staging)",
    )
    parser.add_argument(
        "--confirm",
        help="Must exactly match --staging-db; otherwise the script prompts on an interactive terminal",
    )
    args = parser.parse_args()

    if not STAGING_DB_PATTERN.fullmatch(args.staging_db):
        raise RuntimeError("Staging database name must be lowercase letters, digits, or underscores")
    if not re.search(r"(?:^|[_-])staging(?:$|[_-])", args.staging_db, re.IGNORECASE):
        raise RuntimeError("Staging database name must include the word 'staging'")
    if not STAGING_ROLE_PATTERN.fullmatch(args.staging_role):
        raise RuntimeError("Staging role name must be lowercase letters, digits, or underscores")
    if not 1 <= args.staging_port <= 65535:
        raise RuntimeError("Staging app port must be between 1 and 65535")

    app_dir = Path(args.app_dir).expanduser()
    app_env_file = app_dir / ".env"
    staging_env_file = Path(args.staging_env_file).expanduser() if args.staging_env_file else app_dir / ".env.staging"
    if not staging_env_file.parent.is_dir():
        raise RuntimeError(f"Staging env directory does not exist: {staging_env_file.parent}")
    if staging_env_file.exists():
        raise RuntimeError(f"Refusing to overwrite existing staging env file: {staging_env_file}")
    if staging_env_file.resolve() == app_env_file.resolve():
        raise RuntimeError("Staging env file must not overwrite the production .env")

    raw_url = database_url_from_environment(app_dir)
    connection = parse_database_url(raw_url)
    production_db = str(connection["database"])
    if args.staging_db == production_db:
        raise RuntimeError("Staging database name must differ from the production database")

    confirmation = args.confirm
    if confirmation is None and sys.stdin.isatty():
        confirmation = input(
            f"This creates a NEW empty database named {args.staging_db}, a new login role "
            f"{args.staging_role}, and a private env file at {staging_env_file}. "
            "Only schema is copied; production rows are not. Type the database name to continue: "
        ).strip()
    if confirmation != args.staging_db:
        raise RuntimeError("Confirmation did not match the staging database name; nothing was changed")

    pgpass_path = None
    password = connection["password"]
    fd, pgpass_path = tempfile.mkstemp(prefix="gydschain-staging-", suffix=".pgpass")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as pgpass_file:
            if password is not None:
                line = ":".join(
                    (
                        pgpass_escape(str(connection["host"])),
                        pgpass_escape(str(connection["port"])),
                        "*",
                        pgpass_escape(str(connection["user"])),
                        pgpass_escape(password),
                    )
                )
                pgpass_file.write(line + "\n")
            else:
                source_pgpass = Path(os.environ.get("PGPASSFILE", str(Path.home() / ".pgpass"))).expanduser()
                if source_pgpass.is_file():
                    pgpass_file.write(source_pgpass.read_text(encoding="utf-8"))
    except Exception:
        os.close(fd)
        Path(pgpass_path).unlink(missing_ok=True)
        raise

    try:
        env = connection_environment(connection, pgpass_path)
        for command in ("psql", "pg_dump", "pg_restore"):
            if not any(
                Path(directory, command).is_file() and os.access(Path(directory, command), os.X_OK)
                for directory in os.environ.get("PATH", "").split(os.pathsep)
            ):
                raise RuntimeError(f"Required PostgreSQL tool not found: {command}")

        source_has_users = run(
            [
                "psql", "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only", "--no-align",
                "--command",
                "SELECT EXISTS (SELECT 1 FROM information_schema.tables "
                "WHERE table_schema = 'public' AND table_name = 'users' AND table_type = 'BASE TABLE');",
            ],
            env,
        )
        if source_has_users.lower() not in {"t", "true"}:
            raise RuntimeError("Source database does not contain public.users; refusing to create staging DB")

        target_exists = run(
            [
                "psql", "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only", "--no-align",
                "--command",
                "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = "
                + "'" + args.staging_db + "');",
            ],
            env,
        )
        if target_exists.lower() in {"t", "true"}:
            raise RuntimeError(
                f"Database {args.staging_db} already exists. It was not changed or overwritten."
            )
        if target_exists.lower() not in {"f", "false"}:
            raise RuntimeError("Could not verify whether the staging database already exists")

        role_exists = run(
            [
                "psql", "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only", "--no-align",
                "--command",
                "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '" + args.staging_role + "');",
            ],
            env,
        )
        if role_exists.lower() in {"t", "true"}:
            raise RuntimeError(
                f"Role {args.staging_role} already exists. It was not changed or reused."
            )
        if role_exists.lower() not in {"f", "false"}:
            raise RuntimeError("Could not verify whether the staging role already exists")

        print(f"Creating isolated staging database from {production_db} to {args.staging_db}...")
        stage_password = secrets.token_hex(32)
        staging_connection = dict(
            connection,
            user=args.staging_role,
            password=stage_password,
            database=args.staging_db,
        )
        staging_env = connection_environment(staging_connection, pgpass_path)

        with tempfile.NamedTemporaryFile(prefix="gydschain-staging-", suffix=".dump") as archive:
            dump_env = dict(env)
            dump_env["PGDATABASE"] = production_db
            subprocess.run(
                [
                    "pg_dump", "--no-owner", "--no-privileges", "--schema-only",
                    "--format=custom", "--dbname", production_db,
                ],
                env=dump_env,
                check=True,
                stdout=archive,
                stderr=None,
            )
            archive.flush()

            subprocess.run(
                [
                    "psql", "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--dbname", production_db,
                ],
                input=f'CREATE ROLE "{args.staging_role}" LOGIN PASSWORD \'{stage_password}\';\n',
                env=env,
                check=True,
                text=True,
                stdout=subprocess.PIPE,
                stderr=None,
            )
            append_pgpass(pgpass_path, staging_connection)
            run(
                [
                    "psql", "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--command",
                    f'CREATE DATABASE "{args.staging_db}" OWNER "{args.staging_role}" TEMPLATE template0',
                ],
                env,
            )
            restore_env = dict(staging_env)
            restore_env["PGDATABASE"] = args.staging_db
            subprocess.run(
                [
                    "pg_restore", "--exit-on-error", "--single-transaction", "--no-owner",
                    "--no-privileges", "--dbname", args.staging_db, archive.name,
                ],
                env=restore_env,
                check=True,
                stdout=None,
                stderr=None,
            )

        target_has_users = run(
            [
                "psql", "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only", "--no-align",
                "--command",
                "SELECT EXISTS (SELECT 1 FROM information_schema.tables "
                "WHERE table_schema = 'public' AND table_name = 'users' AND table_type = 'BASE TABLE');",
            ],
            restore_env,
        )
        if target_has_users.lower() not in {"t", "true"}:
            raise RuntimeError("Restore completed but public.users was not found in staging")

        staging_url = build_staging_url(raw_url, args.staging_db, args.staging_role, stage_password)
        staging_env_content = "\n".join(
            (
                "# Private staging-only configuration; do not copy production secrets here.",
                "APP_ENV=staging",
                "NODE_ENV=production",
                f"PORT={args.staging_port}",
                f"SESSION_SECRET={secrets.token_hex(32)}",
                f"STAGING_DATABASE_URL={staging_url}",
                "",
            )
        )
        write_private_file(staging_env_file, staging_env_content, app_env_file)

        print(f"Staging database ready: {args.staging_db}")
        print("Copied schema only; no production user rows, sessions, or tokens were copied.")
        print(f"Staging app config written with mode 600: {staging_env_file}")
        print("Start the staging process with APP_ENV_FILE pointing to that file; its port is isolated.")
        print("Create a disposable staging account through the normal registration flow.")
        return 0
    finally:
        if pgpass_path:
            Path(pgpass_path).unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(f"[staging-db] {exc}", file=sys.stderr)
        raise SystemExit(1)
