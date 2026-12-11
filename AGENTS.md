# Project rules

- Validate all master-installer dependencies before running child setup scripts; this prevents partially modifying hosts when deployment files are missing.
- Test installer execution using temporary repositories and stub commands, never by installing services in the development sandbox.
- Dashboard updates use a production-only detached worker with external private status, exclusive locking and file/dependency rollback; workers survive PM2 restarts and never expose deployment logs to clients.
- Security-event AI runs only from the authenticated monitoring interface, sends allowlisted non-private fields, and persists bounded single-flight admission before inference; this prevents secret disclosure and replay billing after restarts.- Installer options 3/4 generate credentials once into a root-only file (default /root/gydschain-credentials.env) and reuse them on re-runs; the file is parsed, never sourced, so re-installs never rotate passwords unexpectedly.
