export function toSafeAuthUser(user: Record<string, unknown>): Record<string, unknown> {
  const {
    passwordHash: _passwordHash,
    totpSecret: _totpSecret,
    authNonce: _authNonce,
    ...safeUser
  } = user;
  return safeUser;
}
