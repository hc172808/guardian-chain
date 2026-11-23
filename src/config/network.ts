// GYDS Blockchain Network Configuration
// Compatible with Trust Wallet, MetaMask, Phantom (EVM), and any EIP-3085 wallet.

import { GENESIS_CONFIG, TOKENOMICS } from './wallets';

// A browser wallet cannot reach a node at the server's 127.0.0.1 address.
// Route wallet/RPC traffic through this app's public origin; the server then
// forwards it to its local node and can fall back to configured RPCs.
const getAppRpcProxyUrl = (network = 'mainnet') =>
  typeof window !== 'undefined'
    ? new URL(`/api/rpc?network=${encodeURIComponent(network)}`, window.location.origin).toString()
    : '';

// All RPC endpoints — main + backups + local
export const RPC_ENDPOINTS_LIST = {
  main: getAppRpcProxyUrl('mainnet') || 'https://rpc.netlifegy.com',
  backups: [
    'https://rpc2.netlifegy.com',
    'https://rpc3.netlifegy.com',
  ],
  local: [
    'http://localhost:8546',
    ...(import.meta.env.VITE_LOCAL_RPC_URL ? [import.meta.env.VITE_LOCAL_RPC_URL as string] : []),
  ],
};

// Mutable in place (not reassigned) so importers that hold this array
// reference see updates after applyNetworkOverrides() runs at boot.
export const ALL_RPC_ENDPOINTS: string[] = [...new Set([
  ...(getAppRpcProxyUrl() ? [getAppRpcProxyUrl()] : []),
  RPC_ENDPOINTS_LIST.main,
  ...RPC_ENDPOINTS_LIST.backups,
  ...RPC_ENDPOINTS_LIST.local,
])];

function rebuildAllRpcEndpoints() {
  ALL_RPC_ENDPOINTS.length = 0;
  ALL_RPC_ENDPOINTS.push(...new Set([
    ...(getAppRpcProxyUrl() ? [getAppRpcProxyUrl()] : []),
    RPC_ENDPOINTS_LIST.main,
    ...RPC_ENDPOINTS_LIST.backups,
    ...RPC_ENDPOINTS_LIST.local,
  ]));
}

// Admin-configured overrides fetched from the server (Server Config →
// RPC URLs). Falls back silently to the hardcoded defaults above if the
// fetch fails or nothing has been configured — so this is safe to call
// speculatively on every app boot.
export async function applyNetworkOverrides(): Promise<void> {
  try {
    const res = await fetch('/api/network-config');
    if (!res.ok) return;
    const data: { main?: string; backups?: string[]; local?: string[] } = await res.json();
    if (data.main) {
      // Keep the upstream as a fallback, but advertise the same-origin proxy
      // so wallets outside the server never receive 127.0.0.1/0.0.0.0 URLs.
      RPC_ENDPOINTS_LIST.main = getAppRpcProxyUrl('mainnet') || data.main;
      NETWORK_CONFIG.rpcUrls.primary = RPC_ENDPOINTS_LIST.main;
      SERVICE_ENDPOINTS.rpc = RPC_ENDPOINTS_LIST.main;
      TRUST_WALLET_CONFIG.rpcUrl = RPC_ENDPOINTS_LIST.main;
      if (!RPC_ENDPOINTS_LIST.backups.includes(data.main)) {
        RPC_ENDPOINTS_LIST.backups.unshift(data.main);
      }
    }
    if (Array.isArray(data.backups)) {
      RPC_ENDPOINTS_LIST.backups.length = 0;
      RPC_ENDPOINTS_LIST.backups.push(...data.backups);
      NETWORK_CONFIG.rpcUrls.backup = RPC_ENDPOINTS_LIST.backups;
      if (data.backups[0]) SERVICE_ENDPOINTS.rpc2 = data.backups[0];
      if (data.backups[1]) SERVICE_ENDPOINTS.rpc3 = data.backups[1];
    }
    if (Array.isArray(data.local) && data.local.length) {
      // Admin-provided local/self-hosted node URLs take priority over the
      // hardcoded localhost defaults, but keep localhost as a fallback.
      const merged = [...data.local, ...RPC_ENDPOINTS_LIST.local.filter(u => !data.local!.includes(u))];
      RPC_ENDPOINTS_LIST.local.length = 0;
      RPC_ENDPOINTS_LIST.local.push(...merged);
      NETWORK_CONFIG.rpcUrls.local = RPC_ENDPOINTS_LIST.local;
    }
    RPC_CONFIG.fullNodeUrl = NETWORK_CONFIG.rpcUrls.primary;
    rebuildAllRpcEndpoints();
  } catch {
    // Network config endpoint unreachable — keep built-in defaults.
  }
}

// ── Network kinds ───────────────────────────────────────────────────────────
export type NetworkKind = 'mainnet' | 'testnet' | 'devnet';

// Mainnet
export const NETWORK_CONFIG = {
  chainId: 198282,
  chainIdHex: '0x3068a',
  chainName: 'GYDS Network',
  nativeCurrency: {
    name: TOKENOMICS.name,
    symbol: TOKENOMICS.symbol,
    decimals: TOKENOMICS.decimals,
  },
  rpcUrls: {
    primary: RPC_ENDPOINTS_LIST.main,
    backup: RPC_ENDPOINTS_LIST.backups,
    local: RPC_ENDPOINTS_LIST.local,
  },
  blockExplorerUrls: ['https://explorer.netlifegy.com'],
  iconUrls: ['https://app.netlifegy.com/icon.png'],
};

// Testnet
export const TESTNET_CONFIG = {
  chainId: 198281,
  chainIdHex: '0x30689',
  chainName: 'GYDS Testnet',
  nativeCurrency: { name: 'Test GYDS', symbol: 'TGYDS', decimals: 18 },
  rpcUrls: {
    primary: getAppRpcProxyUrl('testnet') || 'https://testnet-rpc.netlifegy.com',
    backup: [] as string[],
    local: ['http://localhost:8600'],
  },
  blockExplorerUrls: ['https://testnet-explorer.netlifegy.com'],
  iconUrls: [] as string[],
};

// Development network
export const DEVNET_CONFIG = {
  chainId: 198283,
  chainIdHex: '0x3068b',
  chainName: 'GYDS Devnet',
  nativeCurrency: { name: 'Dev GYDS', symbol: 'dGYDS', decimals: 18 },
  rpcUrls: {
    primary: getAppRpcProxyUrl('devnet') || 'https://devnet-rpc.netlifegy.com',
    backup: [] as string[],
    local: ['http://localhost:8700'],
  },
  blockExplorerUrls: ['https://devnet-explorer.netlifegy.com'],
  iconUrls: [] as string[],
};

export const NETWORK_BY_KIND = {
  mainnet: NETWORK_CONFIG,
  testnet: TESTNET_CONFIG,
  devnet: DEVNET_CONFIG,
} as const;

// Service endpoints
export const SERVICE_ENDPOINTS = {
  rpc: 'https://rpc.netlifegy.com',
  rpc2: 'https://rpc2.netlifegy.com',
  rpc3: 'https://rpc3.netlifegy.com',
  ws: 'wss://ws.netlifegy.com',
  explorer: 'https://explorer.netlifegy.com',
  vpn: 'vpn.netlifegy.com',
  testnetRpc: 'https://testnet-rpc.netlifegy.com',
  devnetRpc: 'https://devnet-rpc.netlifegy.com',
};

// EIP-3085 params for wallet_addEthereumChain
export const getNetworkParams = (kind: NetworkKind = 'mainnet') => {
  const config = NETWORK_BY_KIND[kind];
  return {
    chainId: config.chainIdHex,
    chainName: config.chainName,
    nativeCurrency: config.nativeCurrency,
    // EIP-3085 wallets verify every advertised endpoint. Keep the wallet
    // configuration on the app's canonical, network-specific proxy instead
    // of advertising legacy backup RPCs that may be offline or misconfigured.
    rpcUrls: [config.rpcUrls.primary],
    blockExplorerUrls: config.blockExplorerUrls,
    iconUrls: config.iconUrls ?? [],
  };
};

// ── Provider discovery ──────────────────────────────────────────────────────
//
// Old code only checked window.ethereum, which misses:
//   • Phantom EVM (exposed at window.phantom?.ethereum)
//   • EIP-6963 multi-provider wallets that don't always inject window.ethereum
//   • Mobile wallets that only inject inside their own in-app browser
//
// We now scan every known location and return the first usable provider.

type EIP1193 = {
  request: (args: { method: string; params?: any[] }) => Promise<any>;
  on?: (event: string, callback: (...args: any[]) => void) => void;
  removeListener?: (event: string, callback: (...args: any[]) => void) => void;
  isMetaMask?: boolean;
  isTrust?: boolean;
  isPhantom?: boolean;
  isCoinbaseWallet?: boolean;
};

const eip6963Providers: { info: { name: string; rdns: string }; provider: EIP1193 }[] = [];

const isEIP1193Provider = (value: unknown): value is EIP1193 =>
  !!value &&
  (typeof value === 'object' || typeof value === 'function') &&
  typeof (value as EIP1193).request === 'function';

if (typeof window !== 'undefined') {
  window.addEventListener('eip6963:announceProvider', (event: any) => {
    if (isEIP1193Provider(event?.detail?.provider)) eip6963Providers.push(event.detail);
  });
  // Ask any wallet that supports EIP-6963 to announce itself.
  window.dispatchEvent(new Event('eip6963:requestProvider'));
}

export const getEthereumProvider = (): EIP1193 | null => {
  if (typeof window === 'undefined') return null;

  const injected = (window as any).ethereum;
  const candidates: unknown[] = [
    ...(Array.isArray(injected?.providers) ? injected.providers : []),
    injected,
    (window as any).phantom?.ethereum,
    (window as any).trustwallet,
    ...eip6963Providers.map(({ provider }) => provider),
  ];
  const usableProviders = [...new Set(candidates.filter(isEIP1193Provider))];

  // Some wallet browsers expose a placeholder or legacy object as
  // window.ethereum. Only return providers that can actually handle EIP-1193
  // requests, and prefer familiar providers when multiple are injected.
  return (
    usableProviders.find((provider) => provider.isMetaMask) ??
    usableProviders.find((provider) => provider.isTrust) ??
    usableProviders[0] ??
    null
  );
};

export const hasEthereumProvider = (): boolean => !!getEthereumProvider();

// Mobile in-app browser detection — useful for the user-facing error.
export const isMobile = (): boolean =>
  typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);

const noWalletError = (): Error => {
  const mobile = isMobile();
  return new Error(
    mobile
      ? 'No EVM wallet found in this browser. On mobile, open this site INSIDE your wallet app (MetaMask → Browser tab, Trust Wallet → DApps, Phantom → Browser). Once the page is loaded inside the wallet app, the "Add Network" button will work.'
      : 'No EVM wallet detected. Install MetaMask, Trust Wallet (Brave Wallet), or Phantom (with EVM enabled), then refresh this page. If a wallet is installed, make sure its extension is unlocked and enabled for this site.',
  );
};

// Add network to whichever wallet we found.
export const addNetworkToWallet = async (kind: NetworkKind = 'mainnet'): Promise<boolean> => {
  const provider = getEthereumProvider();
  if (!provider) throw noWalletError();

  const params = getNetworkParams(kind);

  try {
    const rpcResponse = await fetch(params.rpcUrls[0], {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_chainId', params: [], id: 1 }),
    });
    let rpcData: any;
    try {
      rpcData = await rpcResponse.json();
    } catch {
      throw new Error(`The ${params.chainName} RPC returned a non-JSON response. Check that its URL points to a public JSON-RPC endpoint.`);
    }
    if (!rpcResponse.ok) {
      const detail = typeof rpcData?.error?.message === 'string' ? ` ${rpcData.error.message}` : '';
      throw new Error(`The ${params.chainName} RPC check failed (HTTP ${rpcResponse.status}).${detail}`);
    }
    if (rpcData?.error) {
      const detail = typeof rpcData.error.message === 'string' ? ` ${rpcData.error.message}` : '';
      throw new Error(`The ${params.chainName} RPC could not verify its chain ID.${detail}`);
    }
    if (typeof rpcData?.result !== 'string' || !/^0x[0-9a-f]+$/i.test(rpcData.result)) {
      throw new Error(`The ${params.chainName} RPC returned an invalid chain ID. It must be a 0x-prefixed hexadecimal value.`);
    }
    let actualChainId: bigint;
    try {
      actualChainId = BigInt(rpcData.result);
    } catch {
      throw new Error(`The ${params.chainName} RPC returned an invalid chain ID.`);
    }
    if (actualChainId !== BigInt(params.chainId)) {
      throw new Error(
        `The ${params.chainName} RPC reports chain ID ${actualChainId.toString()}, but this network is configured as ${BigInt(params.chainId).toString()}.`,
      );
    }

    await provider.request({ method: 'wallet_addEthereumChain', params: [params] });
    return true;
  } catch (error: any) {
    if (error?.code === 4001) throw new Error('You rejected the request in your wallet.');
    const msg = (error as any)?.data?.message || error?.message || 'Failed to add network';
    if (/unrecognized chain id/i.test(String(msg))) {
      throw new Error(
        `The RPC returned the expected chain ID ${BigInt(params.chainId).toString()}, but your wallet rejected adding ${params.chainName}. ` +
        `If GYDS Network is already saved, update its RPC URL to ${params.rpcUrls[0]} or switch to it. Otherwise, add it manually.`,
      );
    }
    throw new Error(msg);
  }
};

// Switch to a network (auto-add if missing).
export const switchToNetwork = async (kind: NetworkKind = 'mainnet'): Promise<boolean> => {
  const provider = getEthereumProvider();
  if (!provider) throw noWalletError();

  const cfg = NETWORK_BY_KIND[kind];
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: cfg.chainIdHex }] });
    return true;
  } catch (error: any) {
    if (error?.code === 4902) return addNetworkToWallet(kind);
    throw error;
  }
};

export const isOnGYDSNetwork = async (): Promise<boolean> => {
  const provider = getEthereumProvider();
  if (!provider) return false;
  try {
    const chainId = await provider.request({ method: 'eth_chainId' });
    return [NETWORK_CONFIG.chainIdHex, TESTNET_CONFIG.chainIdHex, DEVNET_CONFIG.chainIdHex].includes(chainId);
  } catch {
    return false;
  }
};

// Trust Wallet specific configuration (legacy export — kept for backwards-compat)
export const TRUST_WALLET_CONFIG = {
  chainId: NETWORK_CONFIG.chainId,
  name: NETWORK_CONFIG.chainName,
  symbol: TOKENOMICS.symbol,
  decimals: TOKENOMICS.decimals,
  rpcUrl: NETWORK_CONFIG.rpcUrls.primary,
  blockExplorerUrl: NETWORK_CONFIG.blockExplorerUrls[0],
};

export const RPC_CONFIG = {
  fullNodeUrl: NETWORK_CONFIG.rpcUrls.primary,
  backupUrls: RPC_ENDPOINTS_LIST.backups,
  localUrls: RPC_ENDPOINTS_LIST.local,
  wsUrl: 'wss://ws.netlifegy.com',
  timeout: 30000,
  retryAttempts: 3,
  retryDelay: 1000,
};

export const RPC_ENDPOINTS = {
  methods: {
    'eth_chainId': 'Returns the chain ID',
    'net_version': 'Returns the network ID',
    'eth_protocolVersion': 'Returns the protocol version',
    'net_listening': 'Returns true if actively listening',
    'net_peerCount': 'Returns number of peers',
    'eth_blockNumber': 'Returns latest block number',
    'eth_getBlockByNumber': 'Returns block by number',
    'eth_getBlockByHash': 'Returns block by hash',
    'eth_getBalance': 'Returns account balance',
    'eth_getTransactionCount': 'Returns account nonce',
    'eth_getCode': 'Returns code at address',
    'eth_getStorageAt': 'Returns storage at position',
    'eth_sendRawTransaction': 'Submits signed transaction',
    'eth_getTransactionByHash': 'Returns transaction by hash',
    'eth_getTransactionReceipt': 'Returns transaction receipt',
    'eth_estimateGas': 'Estimates gas for transaction',
    'eth_gasPrice': 'Returns current gas price',
    'eth_call': 'Executes call without creating transaction',
    'eth_subscribe': 'Subscribe to events',
    'eth_unsubscribe': 'Unsubscribe from events',
  },
  miningMethods: {
    'gyds_getMiningWork': 'Get current mining work',
    'gyds_submitShare': 'Submit mining share',
    'gyds_getMiningStats': 'Get miner statistics',
    'gyds_getPoolInfo': 'Get pool information',
  },
  validatorMethods: {
    'gyds_getValidators': 'Get validator list',
    'gyds_getValidatorInfo': 'Get validator details',
    'gyds_stake': 'Stake tokens',
    'gyds_unstake': 'Unstake tokens',
  },
};

export const GAS_CONFIG = {
  baseFeePerGas: 1000000000,
  maxPriorityFeePerGas: 1500000000,
  gasLimits: {
    transfer: 21000,
    tokenTransfer: 65000,
    contractDeploy: 3000000,
    contractCall: 100000,
  },
};

declare global {
  interface Window {
    ethereum?: EIP1193 & { providers?: EIP1193[] };
    phantom?: { ethereum?: EIP1193 };
    trustwallet?: EIP1193;
  }
}
