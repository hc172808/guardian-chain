export type BalanceToken = "GYDS" | "GYD" | "GUSD";

const TOKEN_OPERATION_RULES: Record<
  BalanceToken,
  { credit: readonly string[]; debit: readonly string[] }
> = {
  GYDS: {
    credit: ["mint_gyds", "premine_gyds", "mint", "bridge_mint_gyds", "mining_reward"],
    debit: ["burn_gyds", "burn", "bridge_burn_gyds"],
  },
  GYD: {
    credit: ["mint_gyd", "premine_gyd"],
    debit: ["burn_gyd"],
  },
  GUSD: {
    credit: ["mint_gusd", "premine_gusd"],
    debit: ["burn_gusd"],
  },
};

export function getTokenOperationTypes(token: BalanceToken) {
  return TOKEN_OPERATION_RULES[token];
}

export function getTokenOperationBalanceDelta(
  operationType: unknown,
  token: BalanceToken,
  amount: number,
): number {
  const operation = String(operationType ?? "").toLowerCase();
  const rules = TOKEN_OPERATION_RULES[token];
  if (rules.credit.includes(operation)) return amount;
  if (rules.debit.includes(operation)) return -amount;
  return 0;
}
