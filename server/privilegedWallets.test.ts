import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ADMIN_WALLET, getAdminWalletAddresses, getRolesForWallet, isAdminWallet, isFounderWallet, isPrivilegedWallet as isPrivilegedLike } from "./privilegedWallets";

const originalAdmin = process.env.ADMIN_WALLET;
const originalAdminAddress = process.env.ADMIN_WALLET_ADDRESS;
const originalGydsAdmin = process.env.GYDS_ADMIN_WALLET;

afterEach(() => {
  if (originalAdmin === undefined) delete process.env.ADMIN_WALLET; else process.env.ADMIN_WALLET = originalAdmin;
  if (originalAdminAddress === undefined) delete process.env.ADMIN_WALLET_ADDRESS; else process.env.ADMIN_WALLET_ADDRESS = originalAdminAddress;
  if (originalGydsAdmin === undefined) delete process.env.GYDS_ADMIN_WALLET; else process.env.GYDS_ADMIN_WALLET = originalGydsAdmin;
});

describe("privileged wallet configuration", () => {
  it("includes the configured admin wallet by default", () => {
    delete process.env.ADMIN_WALLET;
    delete process.env.ADMIN_WALLET_ADDRESS;
    delete process.env.GYDS_ADMIN_WALLET;
    expect(DEFAULT_ADMIN_WALLET).toBe("0xbeeb0034a7a0019fe12aa36025082d072ebd4a34");
    expect(getAdminWalletAddresses()).toContain(DEFAULT_ADMIN_WALLET);
    expect(isAdminWallet("0xBEEB0034a7A0019fe12aa36025082d072eBd4A34")).toBe(true);
    expect(getRolesForWallet("0xBEEB0034a7A0019fe12aa36025082d072eBd4A34")).toEqual(["user", "admin"]);
  });

  it("keeps the founder wallet as founder+admin and never grants admin to an invalid address", () => {
    expect(isFounderWallet("0x6422d12bfaddee5142bfad21b3006a74d09017b1")).toBe(true);
    expect(getRolesForWallet("0x6422d12bfaddee5142bfad21b3006a74d09017b1")).toEqual(["user", "admin", "founder"]);
    expect(isPrivilegedLike("not-an-address")).toBe(false);
  });

  it("honors ADMIN_WALLET and GYDS_ADMIN_WALLET overrides", () => {
    process.env.ADMIN_WALLET = "0x1111111111111111111111111111111111111111";
    expect(isAdminWallet("0x1111111111111111111111111111111111111111")).toBe(true);
    process.env.GYDS_ADMIN_WALLET = "0x2222222222222222222222222222222222222222";
    expect(isAdminWallet("0x2222222222222222222222222222222222222222")).toBe(true);
  });
});

