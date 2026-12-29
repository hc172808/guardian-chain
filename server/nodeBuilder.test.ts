import { describe, expect, it } from "vitest";
import { parseEnodeHost, validateNodeBuildRequest } from "./nodeBuilder";

const ENODE = `enode://${"a".repeat(128)}@203.0.113.10:30303`;

describe("dashboard node builder validation", () => {
  it("parses the host from an enode URL", () => {
    expect(parseEnodeHost(ENODE)).toBe("203.0.113.10");
    expect(parseEnodeHost("enode://bad")).toBeNull();
  });

  it("allows only one role for explorer node-setup.sh", () => {
    const result = validateNodeBuildRequest({
      engine: "explorer",
      roles: ["full", "lite"],
      mainNodeIp: "203.0.113.10",
      genesisFile: "/etc/gyds/genesis.json",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/ONE node per server/i);
  });

  it("rejects malformed enode URLs", () => {
    const result = validateNodeBuildRequest({
      engine: "explorer",
      roles: ["full"],
      mainNodeEnode: "enode://not-a-key@host:30303",
      genesisFile: "/etc/gyds/genesis.json",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Enode URLs/);
  });

  it("derives MAIN_IP and FULL_NODE_IPS from submitted enode URLs", () => {
    const result = validateNodeBuildRequest({
      engine: "guardian",
      roles: ["fullnode"],
      mainNodeEnode: ENODE,
      fullNodeEnodes: `enode://${"b".repeat(128)}@203.0.113.11:30303`,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.normalized.mainNodeIp).toBe("203.0.113.10");
      expect(result.normalized.fullNodeIps).toEqual(["203.0.113.11"]);
    }
  });

  it("rejects unsupported roles and invalid wallet addresses", () => {
    expect(validateNodeBuildRequest({ engine: "explorer", roles: ["bootnode"] }).ok).toBe(false);
    const badWallet = validateNodeBuildRequest({ engine: "explorer", roles: ["main"], adminWallet: "nope" });
    expect(badWallet.ok).toBe(false);
  });
});
