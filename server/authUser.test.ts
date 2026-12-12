import { describe, expect, it } from "vitest";
import { toSafeAuthUser } from "./authUser";

describe("toSafeAuthUser", () => {
  it("never returns password hashes, two-step secrets, or login nonces", () => {
    const result = toSafeAuthUser({
      id: "founder_bootstrap_001",
      username: "founder",
      passwordHash: "private-password-hash",
      totpSecret: "private-two-step-secret",
      authNonce: "private-login-nonce",
    });

    expect(result).toEqual({ id: "founder_bootstrap_001", username: "founder" });
    expect(result).not.toHaveProperty("passwordHash");
    expect(result).not.toHaveProperty("totpSecret");
    expect(result).not.toHaveProperty("authNonce");
  });

  it("preserves public account fields without mutating the session user", () => {
    const user = {
      id: "user-1",
      username: "person",
      displayName: "Person",
      roles: ["user"],
      passwordHash: "private-password-hash",
    };

    expect(toSafeAuthUser(user)).toEqual({
      id: "user-1",
      username: "person",
      displayName: "Person",
      roles: ["user"],
    });
    expect(user.passwordHash).toBe("private-password-hash");
  });
});
