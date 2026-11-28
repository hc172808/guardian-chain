export const BOOTSTRAP_PASSWORD_MIN_LENGTH = 16;

export function getBootstrapPasswordError(
  founderPassword: unknown,
  adminPassword: unknown,
): string | null {
  if (typeof founderPassword !== "string" || typeof adminPassword !== "string" || !founderPassword || !adminPassword) {
    return "Both founder and admin bootstrap passwords must be configured.";
  }

  if (
    founderPassword !== founderPassword.trim() ||
    adminPassword !== adminPassword.trim() ||
    /[\r\n]/.test(founderPassword) ||
    /[\r\n]/.test(adminPassword)
  ) {
    return "Bootstrap passwords cannot have leading/trailing whitespace or line breaks.";
  }

  if (
    founderPassword.length < BOOTSTRAP_PASSWORD_MIN_LENGTH ||
    adminPassword.length < BOOTSTRAP_PASSWORD_MIN_LENGTH
  ) {
    return `Each bootstrap password must be at least ${BOOTSTRAP_PASSWORD_MIN_LENGTH} characters.`;
  }

  if (founderPassword === adminPassword) {
    return "Founder and admin bootstrap passwords must be different.";
  }

  return null;
}
