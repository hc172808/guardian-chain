import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock, hashMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  hashMock: vi.fn(),
}));

vi.mock("./db", () => ({ pool: { query: queryMock } }));
vi.mock("bcryptjs", () => ({ default: { hash: hashMock } }));

import { seedFounder } from "./seed";

const originalFounderPassword = process.env.FOUNDER_PASSWORD;
const originalAdminPassword = process.env.ADMIN_PASSWORD;

let existingUsers: Array<{ id: string; username: string }> = [];

function setPasswordEnv(founder?: string, admin?: string) {
  if (founder === undefined) delete process.env.FOUNDER_PASSWORD;
  else process.env.FOUNDER_PASSWORD = founder;

  if (admin === undefined) delete process.env.ADMIN_PASSWORD;
  else process.env.ADMIN_PASSWORD = admin;
}

beforeEach(() => {
  existingUsers = [];
  setPasswordEnv("FounderBootstrapPassword-2026!", "AdminBootstrapPassword-Different-2026!");
  queryMock.mockReset();
  hashMock.mockReset().mockImplementation(async (password: string) => `hashed:${password}`);
  queryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").toLowerCase();

    if (normalized.includes("select id from users where lower(wallet_address)")) {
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
