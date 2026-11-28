import { pool } from "./db";
import bcrypt from "bcryptjs";
import { getReservedWalletConfiguration, TOTAL_GENESIS_SUPPLY } from "./reservedWallets";
import { getBootstrapPasswordError } from "./bootstrapPasswords";


// ─── Founder wallet ────────────────────────────────────────────────────────────
// This address is granted admin + founder roles on every startup.
// Ownership is cryptographically verified at login (nonce + signature), so only
// the holder of the private key can actually authenticate as admin/founder.
// Override with FOUNDER_WALLET_ADDRESS env var if the key is rotated.
const FOUNDER_WALLET = (
  process.env.FOUNDER_WALLET_ADDRESS ?? process.env.FOUNDER_WALLET ?? "0x6422d12bfaddee5142bfad21b3006a74d09017b1"
).toLowerCase();

// ─── helpers ─────────────────────────────────────────────────────────────────

async function grantRoles(userId: string, roles: string[]) {
  for (const role of roles) {
    await pool.query(
      `INSERT INTO user_roles (id, user_id, role)
       VALUES (gen_random_uuid(), $1, $2)
       ON CONFLICT DO NOTHING`,
      [userId, role]
    );
  }
}

// ─── seedFounder ─────────────────────────────────────────────────────────────

export async function seedFounder() {
  try {
    const founderPassword = process.env.FOUNDER_PASSWORD;
    const adminPassword = process.env.ADMIN_PASSWORD;

    // ── Step 1: Grant roles to whoever owns the founder wallet ───────────────
    const walletRow = await pool.query(
      `SELECT id FROM users WHERE LOWER(wallet_address) = $1 LIMIT 1`,
      [FOUNDER_WALLET]
    );
    if (walletRow.rows.length > 0) {
      await grantRoles(walletRow.rows[0].id, ["user", "admin", "founder"]);
      console.log("[seed] Ensured admin/founder on wallet account:", walletRow.rows[0].id);
    } else {
      console.log("[seed] No wallet account for founder — connect wallet to claim admin.");
    }

    const accountResult = await pool.query(
      `SELECT id, username FROM users WHERE username = ANY($1::text[])`,
      [["founder", "admin"]]
    );
    const accountIds = new Map<string, string>(
      (accountResult.rows as Array<{ id: string; username: string }>).map((row) => [row.username, row.id])
    );

    const bootstrapAccounts = [
      {
        username: "founder",
        id: "founder_bootstrap_001",
        email: "founder@gydschain.local",
        firstName: "Founder",
        lastName: "GYDSchain",
        displayName: "Founder",
        password: founderPassword,
        roles: ["user", "admin", "founder"],
      },
      {
        username: "admin",
        id: "admin_bootstrap_001",
        email: "admin@gydschain.local",
        firstName: "Admin",
        lastName: "User",
        displayName: "Admin",
        password: adminPassword,
        roles: ["user", "admin"],
      },
    ];

    const missingAccounts = bootstrapAccounts.filter((account) => !accountIds.has(account.username));
    const passwordError = missingAccounts.length
      ? getBootstrapPasswordError(founderPassword, adminPassword)
      : null;

    if (passwordError) {
      console.warn(
        `[seed] Missing password bootstrap accounts were not created: ${passwordError} ` +
        "Existing usernames and password hashes were left unchanged."
      );
    }

    for (const account of bootstrapAccounts) {
      let accountId = accountIds.get(account.username);

      if (!accountId) {
        if (passwordError || !account.password) continue;

        const passwordHash = await bcrypt.hash(account.password, 12);
        const inserted = await pool.query(
          `INSERT INTO users (id, email, username, password_hash, first_name, last_name, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())
            ON CONFLICT (username) DO NOTHING
            RETURNING id`,
          [account.id, account.email, account.username, passwordHash, account.firstName, account.lastName]
        );
        accountId = inserted.rows[0]?.id;

        // A concurrent startup may have created the account first. Re-read it
        // rather than updating its password or identity fields.
        if (!accountId) {
          const existing = await pool.query(
            `SELECT id FROM users WHERE username=$1 LIMIT 1`,
            [account.username]
          );
          accountId = existing.rows[0]?.id;
        }
        if (!accountId) throw new Error(`Bootstrap ${account.username} account could not be created or found`);
        accountIds.set(account.username, accountId);
      }

      await pool.query(
        `INSERT INTO profiles (id, user_id, email, username, display_name, role)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)
         ON CONFLICT (user_id) DO UPDATE SET display_name=$4, role=$5`,
        [accountId, account.email, account.username, account.displayName, account.username]
      );
      await grantRoles(accountId, account.roles);
    }

    if (missingAccounts.length && passwordError) {
      console.warn(
        "[seed] Configure two distinct, strong FOUNDER_PASSWORD and ADMIN_PASSWORD values " +
        "before opening password bootstrap accounts to public access."
      );
    } else {
      console.log("[seed] Bootstrap accounts ready; existing usernames and passwords were preserved.");
    }
  } catch (err: any) {
    console.error("[seed] Founder seed error:", err.message);
  }
}

// ─── seedFirewallDefaults ─────────────────────────────────────────────────────

export async function seedFirewallDefaults() {
  try {
    const { rows } = await pool.query(`SELECT COUNT(*) FROM firewall_rules`);
    if (parseInt(rows[0].count, 10) > 0) return;

    const defaultRules = [
      { rule_type: "port", action: "allow", protocol: "tcp", port: "22",   direction: "inbound",  description: "SSH" },
      { rule_type: "port", action: "allow", protocol: "tcp", port: "80",   direction: "inbound",  description: "HTTP" },
      { rule_type: "port", action: "allow", protocol: "tcp", port: "443",  direction: "inbound",  description: "HTTPS" },
      { rule_type: "port", action: "allow", protocol: "tcp", port: "5001", direction: "inbound",  description: "App API" },
      { rule_type: "port", action: "deny",  protocol: "tcp", port: "3306", direction: "inbound",  description: "Block MySQL" },
    ];

    for (const rule of defaultRules) {
      await pool.query(
        `INSERT INTO firewall_rules (id, rule_type, action, protocol, port, direction, description, is_active, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, true, NOW(), NOW())
         ON CONFLICT DO NOTHING`,
        [rule.rule_type, rule.action, rule.protocol, rule.port, rule.direction, rule.description]
      );
    }
    console.log("[seed] Default firewall rules created");
  } catch (err: any) {
    console.warn("[seed] Firewall defaults error:", err.message);
  }
}

// ─── seedGenesisAllocations ──────────────────────────────────────────────────
// Writes the 3,000,000,000 GYDS genesis distribution into a fresh database as
// confirmed `premine_gyds` token_operations rows — one per reserved wallet.
//
// Existing databases are deliberately left untouched so a restart cannot
// rewrite the supply or balances of a running network.
export async function seedGenesisAllocations() {
  const walletConfiguration = getReservedWalletConfiguration();
  if (!walletConfiguration.configured) {
    console.warn(
      `[seed] Genesis allocation seed skipped; configure all reserved recipient addresses: ${walletConfiguration.issues.map((issue) => issue.envVar).join(", ")}`,
    );
    return;
  }

  let client: any;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gyds_genesis_allocations'))");

    const existingSupply = await client.query(`SELECT id FROM token_price LIMIT 1`);
    const existingOperations = await client.query(`SELECT 1 FROM token_operations LIMIT 1`);
    if (existingSupply.rows.length > 0 || existingOperations.rows.length > 0) {
      await client.query("ROLLBACK");
      console.log("[seed] Existing supply or token activity found; leaving it unchanged");
      return;
    }

    let inserted = 0;
    for (const w of walletConfiguration.wallets) {
      const txHash = `genesis:${w.key}`;
      await client.query(
        `INSERT INTO token_operations
           (id, operation_type, amount, usdt_amount, wallet_address, tx_hash, status, network, created_at)
         VALUES (gen_random_uuid(), 'premine_gyds', $1, 0, $2, $3, 'confirmed', 'mainnet', NOW())`,
        [String(w.allocation), w.address.toLowerCase(), txHash]
      );
      inserted++;
    }

    await client.query(
      `INSERT INTO token_price (id, price, total_supply, circulating_supply, burned_total, updated_at)
       VALUES (gen_random_uuid(), 0.0000001, $1, $1, 0, NOW())`,
      [String(TOTAL_GENESIS_SUPPLY)]
    );
    await client.query("COMMIT");

    if (inserted > 0) {
      console.log(`[seed] Genesis allocations written for ${inserted} reserved wallet(s) — ${TOTAL_GENESIS_SUPPLY.toLocaleString()} GYDS total`);
    }
  } catch (err: any) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.warn("[seed] Genesis allocation seed error:", err.message);
  } finally {
    client?.release();
  }
}
