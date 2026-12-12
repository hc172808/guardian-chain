# Task roadmap

## Sign-in and account creation

- [x] Restore the local account API and reproduce sign-in and registration failures.
- [x] Fix profile creation during registration without weakening account security; use the new dedicated `gydschain` database and leave the shared database unchanged.
- [x] Fix the post-login redirect/session handling and verify both flows end to end in a browser.
- [x] Bootstrap founder/admin with the user's distinct secure-form passwords; verify both admin dashboards and sessions after reload.
- [x] Keep password hashes, two-step secrets, and login nonces out of the account response; add focused regression tests.
- [x] Review and remove only the four temporary `e2e_` accounts and their linked test records; preserve real accounts and data.

## Installer credential generation

- [x] Make install.sh options 3 and 4 automatically generate required credentials without interactive prompts.
- [x] Save credentials in a private, reusable file with restricted permissions and clear output; add isolated installer tests.

## AI security event explanations

- [ ] Add admin-authenticated AI Gateway summaries of new monitoring events with private fields excluded and duplicate requests prevented.
- [ ] Show short explanations and unavailable states in the monitoring view; run focused tests.

## Remove demo and mock data

- [ ] Inventory user-facing sample records, simulated metrics, fake activity, and fallback demo data.
- [ ] Replace demo content with live queries or honest empty/unavailable states without changing real records.
- [ ] Review stored records and delete only clearly marked demo data; preserve founder, user, treasury, and blockchain records.
- [ ] Run focused regression checks and verify the main screens render without demo content.
- [ ] Record the completed cleanup in todo.md.

## Database connection and RPC verification

- [x] Update the saved database connection securely; review marked demo records read-only before any deletion. Connected to `postgres`, found zero marked candidates, and deleted nothing.
- [x] Test the remote RPC endpoint and record the result without changing live records. HTTPS and health paths return Cloudflare 502; origin-node availability remains with the remote server.

## Installer debugging

- [ ] Audit and verify locally bundled node sources against `nodes-requirements.md`; establish real chain compatibility before production use.
- [ ] Fix master-installer argument handling, dependency preflight and unattended child-script execution.
- [ ] Fix requirements client-only startup and preserve existing firewall rules.
- [ ] Run isolated installer regression tests and existing script checks.
- [ ] Record results in todo.md; server installation remains unverified without running on the target host.
- [ ] Make the admin Git update button run a detached, auditable pull/build/restart with health verification and rollback; test with stub commands.