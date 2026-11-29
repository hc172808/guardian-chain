import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock, hashMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  hashMock: vi.fn(),
}));

vi.mock("./db", () => ({ pool: { query: queryMock } }));
vi.mock("bcryptjs", () => ({ default: { hash: hashMock } }));

import { seedFirewallDefaults, seedFounder } from "./seed";

const originalFounderPassword = process.env.FOUNDER_PASSWORD;
const originalAdminPassword = process.env.ADMIN_PASSWORD;

let existingUsers: Array<{ id: string; username: string }> = [];
let existingFirewallRules: Array<Record<string, any>> = [];
let existingJails: Array<Record<string, any>> = [];
let existingRateLimits: Array<Record<string, any>> = [];
let existingDdos: Array<Record<string, any>> = [];

function setPasswordEnv(founder?: string, admin?: string) {
  if (founder === undefined) delete process.env.FOUNDER_PASSWORD;
  else process.env.FOUNDER_PASSWORD = founder;

  if (admin === undefined) delete process.env.ADMIN_PASSWORD;
  else process.env.ADMIN_PASSWORD = admin;
}

beforeEach(() => {
  existingUsers = [];
  existingFirewallRules = [];
  existingJails = [];
  existingRateLimits = [];
  existingDdos = [];
  setPasswordEnv("FounderBootstrapPassword-2026!", "AdminBootstrapPassword-Different-2026!");
  queryMock.mockReset();
  hashMock.mockReset().mockImplementation(async (password: string) => `hashed:${password}`);
  queryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").toLowerCase();

    if (normalized.includes("select id from users where lower(wallet_address)")) {
      return { rows: [] };
    }
    if (normalized.includes("select rule_type, action, protocol, port, ip_address, direction from firewall_rules")) {
      return { rows: existingFirewallRules };
    }
    if (normalized.includes("select jail_name from fail2ban_jails")) {
      return { rows: existingJails };
    }
    if (normalized.includes("select name, endpoint from rate_limit_rules")) {
      return { rows: existingRateLimits };
    }
    if (normalized.includes("select name, protection_type from ddos_protection")) {
      return { rows: existingDdos };
    }
    if (normalized.includes("insert into firewall_rules")) {
      const [rule_type, action, protocol, port, direction, description] = params as string[];
      existingFirewallRules.push({ rule_type, action, protocol, port, ip_address: null, direction, description, is_active: false });
      return { rows: [] };
    }
    if (normalized.includes("insert into fail2ban_jails")) {
      existingJails.push({ jail_name: params[0], is_enabled: false });
      return { rows: [] };
    }
    if (normalized.includes("insert into rate_limit_rules")) {
      existingRateLimits.push({ name: params[0], endpoint: params[1], is_enabled: false });
      return { rows: [] };
    }
    if (normalized.includes("insert into ddos_protection")) {
      existingDdos.push({ name: params[0], protection_type: params[1], is_enabled: false });
      return { rows: [] };
    }
    if (normalized.includes("select id, username from users")) {
      return { rows: existingUsers };
    }
    if (normalized.includes("insert into users")) {
      const [id, , username] = params as string[];
      return { rows: [{ id, username }] };
    }
    if (normalized.includes("select id from users where username")) {
      const [username] = params as string[];
      return { rows: existingUsers.filter((user) => user.username === username) };
    }
    return { rows: [] };
  });
});

afterEach(() => {
  setPasswordEnv(originalFounderPassword, originalAdminPassword);
  vi.restoreAllMocks();
});

describe("bootstrap account seeding", () => {
  it("does not create missing privileged password accounts without configured credentials", async () => {
    setPasswordEnv();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    await seedFounder();

    const userInserts = queryMock.mock.calls.filter(([sql]) =>
      String(sql).toLowerCase().includes("insert into users")
    );
    expect(userInserts).toHaveLength(0);
    expect(hashMock).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("FOUNDER_PASSWORD"));
  });

  it("creates missing accounts only with distinct configured passwords", async () => {
    await seedFounder();

    const userInserts = queryMock.mock.calls.filter(([sql]) =>
      String(sql).toLowerCase().includes("insert into users")
    );
    expect(userInserts).toHaveLength(2);
    expect(hashMock).toHaveBeenCalledTimes(2);
    expect(userInserts[0][1][3]).toBe("hashed:FounderBootstrapPassword-2026!");
    expect(userInserts[1][1][3]).toBe("hashed:AdminBootstrapPassword-Different-2026!");
  });

  it("never rehashes or overwrites existing account passwords", async () => {
    existingUsers = [
      { id: "founder-existing", username: "founder" },
      { id: "admin-existing", username: "admin" },
    ];
    setPasswordEnv("NewFounderPassword-NotApplied!", "NewAdminPassword-NotApplied!");

    await seedFounder();

    const userWrites = queryMock.mock.calls.filter(([sql]) => {
      const normalized = String(sql).toLowerCase();
      return normalized.includes("insert into users") || normalized.includes("update users");
    });
    expect(userWrites).toHaveLength(0);
    expect(hashMock).not.toHaveBeenCalled();
  });

  it("leaves missing accounts uncreated when configured passwords are identical", async () => {
    const samePassword = "SameBootstrapPassword-2026!";
    setPasswordEnv(samePassword, samePassword);

    await seedFounder();

    const userInserts = queryMock.mock.calls.filter(([sql]) =>
      String(sql).toLowerCase().includes("insert into users")
    );
    expect(userInserts).toHaveLength(0);
    expect(hashMock).not.toHaveBeenCalled();
  });
});

describe("disabled firewall preset seeding", () => {
  it("adds missing UFW, Fail2Ban, rate-limit, and DDoS presets disabled without changing existing rows", async () => {
    existingFirewallRules = [
      { rule_type: "ufw", action: "allow", protocol: "tcp", port: "22", ip_address: null, direction: "in", is_active: true },
      { rule_type: "custom", action: "allow", protocol: "tcp", port: "2222", ip_address: null, direction: "in", is_active: true },
    ];
    existingJails = [{ jail_name: "sshd", is_enabled: true }];
    existingRateLimits = [{ name: "RPC API", endpoint: "/rpc", is_enabled: true }];
    existingDdos = [{ name: "SYN flood starter", protection_type: "syn_flood", is_enabled: true }];

    await seedFirewallDefaults();

    const inserts = queryMock.mock.calls.filter(([sql]) =>
      /insert into (firewall_rules|fail2ban_jails|rate_limit_rules|ddos_protection)/i.test(String(sql)),
    );
    expect(inserts.length).toBeGreaterThan(0);
    for (const [sql] of inserts) {
      expect(String(sql)).toMatch(/values[\s\S]*false/i);
    }
    expect(inserts.some(([sql]) => String(sql).includes("firewall_rules"))).toBe(true);
    expect(inserts.some(([sql]) => String(sql).includes("fail2ban_jails"))).toBe(true);
    expect(inserts.some(([sql]) => String(sql).includes("rate_limit_rules"))).toBe(true);
    expect(inserts.some(([sql]) => String(sql).includes("ddos_protection"))).toBe(true);
    expect(existingFirewallRules.find((rule) => rule.port === "22")?.is_active).toBe(true);
    expect(existingJails.find((jail) => jail.jail_name === "sshd")?.is_enabled).toBe(true);
    expect(existingRateLimits.find((rule) => rule.name === "RPC API")?.is_enabled).toBe(true);
    expect(existingDdos.find((rule) => rule.name === "SYN flood starter")?.is_enabled).toBe(true);
    expect(existingFirewallRules.filter((rule) => rule.is_active === false).length).toBeGreaterThan(0);
    expect(existingJails.filter((jail) => jail.is_enabled === false).length).toBeGreaterThan(0);
    expect(existingRateLimits.filter((rule) => rule.is_enabled === false).length).toBeGreaterThan(0);
    expect(existingDdos.filter((rule) => rule.is_enabled === false).length).toBeGreaterThan(0);

    const mutationsOfExistingRows = queryMock.mock.calls.filter(([sql]) =>
      /update (firewall_rules|fail2ban_jails|rate_limit_rules|ddos_protection)/i.test(String(sql)),
    );
    expect(mutationsOfExistingRows).toHaveLength(0);
  });

  it("is repeatable and includes all configured defaults", async () => {
    await seedFirewallDefaults();
    const firstInsertCount = queryMock.mock.calls.filter(([sql]) =>
      /insert into (firewall_rules|fail2ban_jails|rate_limit_rules|ddos_protection)/i.test(String(sql)),
    ).length;
    expect(firstInsertCount).toBeGreaterThan(0);

    await seedFirewallDefaults();
    const allQueries = queryMock.mock.calls.filter(([sql]) =>
      /insert into (firewall_rules|fail2ban_jails|rate_limit_rules|ddos_protection)/i.test(String(sql)),
    );
    expect(allQueries.length).toBe(firstInsertCount);
  });
});
