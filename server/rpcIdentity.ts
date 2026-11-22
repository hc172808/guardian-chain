export interface RpcNetworkIdentity {
  chainId: number;
  chainIdHex: string;
}

export function buildRpcIdentityResponse(
  method: unknown,
  network: RpcNetworkIdentity,
  requestId: unknown,
) {
  const id = requestId ?? 1;
  if (method === "eth_chainId") {
    return { jsonrpc: "2.0", id, result: network.chainIdHex };
  }
  if (method === "net_version") {
    return { jsonrpc: "2.0", id, result: String(network.chainId) };
  }
  return null;
}
