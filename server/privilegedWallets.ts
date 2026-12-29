export const DEFAULT_FOUNDER_WALLET = "0x6422d12bfaddee5142bfad21b3006a74d09017b1";
export const DEFAULT_ADMIN_WALLET = "0xbeeb0034a7a0019fe12aa36025082d072ebd4a34";

export function normalizeWallet(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return /^0x[a-f0-9]{40}$/.test(trimmed) ? trimmed : null;
}

export function getFounderWalletAddresses(): string[] {
  const candidates = [
    process.env.FOUNDER_WALLET_ADDRESS,
    process.env.FOUNDER_WALLET,
    process.env.GYDS_FOUNDER_WALLET,
    DEFAULT_FOUNDER_WALLET,
  ];
  return Array.from(new Set(candidates.map(normalizeWallet).filter((value): value is string => Boolean(value))));
}

export function getAdminWalletAddresses(): string[] {
  const candidates = [
    process.env.ADMIN_WALLET_ADDRESS,
    process.env.ADMIN_WALLET,
    process.env.GYDS_ADMIN_WALLET,
    DEFAULT_ADMIN_WALLET,
  ];
  const founders = new Set(getFounderWalletAddresses());
  const admins = candidates
    .map(normalizeWallet)
    .filter((value): value is string => Boolean(value) && !founders.has(value as string));
  // The configured admin wallet is always included even when the founder env
  // has not been overridden, except if it is the same address as the founder.
  return Array.from(new Set(admins));
}

export function getFounderWalletAddress(): string {
  return getFounderWalletAddresses()[0] ?? DEFAULT_FOUNDER_WALLET;
}

export function isFounderWallet(address: unknown): boolean {
  const normalized = normalizeWallet(address);
  return Boolean(normalized && getFounderWalletAddresses().includes(normalized));
}

export function isAdminWallet(address: unknown): boolean {
  const normalized = normalizeWallet(address);
  return Boolean(normalized && getAdminWalletAddresses().includes(normalized));
}

export function isPrivilegedWallet(address: unknown): boolean {
  return isFounderWallet(address) || isAdminWallet(address);
}

export function getRolesForWallet(address: unknown): string[] {
  if (isFounderWallet(address)) return ["user", "admin", "founder"];
  if (isAdminWallet(address)) return ["user", "admin"];
  return [];
}
