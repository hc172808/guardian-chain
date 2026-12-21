// Loads the selected env file before imported modules read configuration.
// APP_ENV_FILE supports a separate staging process; otherwise .env is used.
import fs from "fs";
import path from "path";

const selectedEnvFile = process.env.APP_ENV_FILE?.trim();
const envPath = path.resolve(selectedEnvFile || ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key && (selectedEnvFile || process.env[key] === undefined)) process.env[key] = val;
  }
}

// A staging process must never inherit the production connection string.
if (process.env.APP_ENV?.trim().toLowerCase() === "staging") {
  delete process.env.DATABASE_URL;
}
