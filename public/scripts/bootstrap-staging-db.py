#!/usr/bin/env python3
"""Create an isolated, schema-only staging database beside the app's production DB.

Reads DATABASE_URL from the process environment, or parses it from APP_DIR/.env.
The script never prints the URL, never copies production rows, and never modifies
or drops an existing database. It requires the exact target name as confirmation.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

APP_DIR_DEFAULT = "/var/www/gydschain"
STAGING_DB_DEFAULT = "gydschain_staging"
STAGING_DB_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,62}$")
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
        "--confirm",
        help="Must exactly match --staging-db; otherwise the script prompts on an interactive terminal",
    )
    args = parser.parse_args()

    if not STAGING_DB_PATTERN.fullmatch(args.staging_db):
        raise RuntimeError("Staging database name must be lowercase letters, digits, or underscores")

    raw_url = database_url_from_environment(Path(args.app_dir).expanduser())
    connection = parse_database_url(raw_url)
    production_db = str(connection["database"])
    if args.staging_db == production_db:
        raise RuntimeError("Staging database name must differ from the production database")

    confirmation = args.confirm
    if confirmation is None and sys.stdin.isatty():
        confirmation = input(
            f"This creates a NEW empty database named {args.staging_db} on the same PostgreSQL server. "
            "Only schema is copied; production rows are not. Type the database name to continue: "
        ).strip()
    if confirmation != args.staging_db:
        raise RuntimeError("Confirmation did not match the staging database name; nothing was changed")

    pgpass_path = None
    password = connection["password"]
    if password is not None:
        fd, pgpass_path = tempfile.mkstemp(prefix="gydschain-staging-", suffix=".pgpass")
        try:
            os.fchmod(fd, 0o600)
            line = ":".join(
                (
                    pgpass_escape(str(connection["host"])),
                    pgpass_escape(str(connection["port"])),
                    "*",
                    pgpass_escape(str(connection["user"])),
                    pgpass_escape(password),
                )
            )
            with os.fdopen(fd, "w", encoding="utf-8") as pgpass_file:
                pgpass_file.write(line + "\n")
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

        print(f"Creating schema-only staging copy from {production_db} to {args.staging_db}...")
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

            run(
                [
                    "psql", "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--command",
                    f'CREATE DATABASE "{args.staging_db}" TEMPLATE template0',
                ],
                env,
            )
            restore_env = dict(env)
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

        print(f"Staging database ready: {args.staging_db}")
        print("Copied schema only; no production user rows, sessions, or tokens were copied.")
        print("Configure the staging app's server-side DATABASE_URL to use this database.")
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
