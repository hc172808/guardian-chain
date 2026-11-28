import { describe, expect, it } from "vitest";
import { getBootstrapPasswordError } from "./bootstrapPasswords";

describe("bootstrap password policy", () => {
  it("requires both bootstrap passwords", () => {
    expect(getBootstrapPasswordError(undefined, undefined)).toContain("Both founder and admin");
  });

  it("rejects passwords shorter than 16 characters", () => {
    expect(getBootstrapPasswordError("short", "AnotherShortValue")).toContain("at least 16 characters");
  });

  it("requires different founder and admin passwords", () => {
    const password = "SameBootstrapPassword123";
    expect(getBootstrapPasswordError(password, password)).toContain("must be different");
  });

  it("rejects whitespace edges and line breaks that cannot be preserved in .env", () => {
    expect(getBootstrapPasswordError(" leading-space-password", "DistinctAdminPassword123")).toContain("whitespace");
    expect(getBootstrapPasswordError("FounderPassword123\nextra", "DistinctAdminPassword123")).toContain("line breaks");
  });

  it("accepts distinct long passwords without exposing their values in errors", () => {
    expect(
      getBootstrapPasswordError("FounderPassword-Only-2026!", "AdminPassword-Different-2026!")
    ).toBeNull();
  });
});
