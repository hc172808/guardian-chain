---
name: Installer environment preservation
description: Create and extend deployment environment files without replacing server configuration.
---

# Installer environment preservation

For a new dashboard install, create `.env` from the tracked `.env.example`, fill deployment-generated values, and add missing template keys. If `.env` already exists, preserve its values, secrets, and custom settings. Keep the file restricted to mode `600`.

Code/database updates must leave an existing `.env` untouched. Read environment files as data rather than executing them, and do not print their secret values.

**Why:** The user wants installation to populate configuration automatically without losing existing database settings, service credentials, usernames, or passwords during updates.

**How to apply:** Keep `.env.example` safe to commit; make installer initialization copy only when `.env` is absent and merge missing keys without replacing configured values.
