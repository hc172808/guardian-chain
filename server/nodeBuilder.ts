import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { spawn, spawnSync } from "child_process";

export type NodeBuildEngine = "explorer" | "guardian";

export interface NodeBuildRequest {
  engine?: NodeBuildEngine;
  roles?: string[];
  mainNodeIp?: string;
  mainNodeEnode?: string;
  fullNodeIps?: string;
  fullNodeEnodes?: string;
  enodeUrls?: string;
  genesisFile?: string;
  publicRpc?: boolean | string;
  nodeName?: string;
  adminWallet?: string;
  validatorAddress?: string;
  allLocalNodes?: boolean;
}

export interface NodeBuildJob {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  engine: NodeBuildEngine;
  roles: string[];
  currentRole: string | null;
  steps: Array<{ role: string; command: string; status: "pending" | "running" | "succeeded" | "failed"; exitCode: number | null }>;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  logs: string[];
  error: string | null;
}

const EXPLORER_ROLES = ["main", "full", "lite", "rpc", "boost", "validator"] as const;
const GUARDIAN_ROLES = ["all", "fullnode", "litenode", "validator", "rpc", "bootnode", "genesis"] as const;
const ENODE_PATTERN = /^enode:\/\/[0-9a-fA-F]{128}@([A-Za-z0-9._\-\[\]:]+):(\d{1,5})$/;
const IP_OR_HOST_PATTERN = /^[A-Za-z0-9._\-\[\]:]+$/;
const EVM_ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/;
const NODE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,40}$/;

const jobs: NodeBuildJob[] = [];
let activeJobId: string | null = null;

function appDir(): string {
  const candidates = [process.env.DASHBOARD_APP_DIR, process.env.APP_DIR, process.cwd(), "/var/www/gydschain"];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, "public/scripts"))) return path.resolve(dir);
  }
  return path.resolve(process.cwd());
}

function findScript(name: string): string | null {
  const candidates = [
    path.join(appDir(), "public/scripts", name),
    path.join(process.cwd(), "public/scripts", name),
    path.join("/var/www/gydschain/public/scripts", name),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

export function parseEnodeHost(enode: string): string | null {
  const match = ENODE_PATTERN.exec(enode.trim());
  return match ? match[1] : null;
}

function parseList(value: unknown): string[] {
  return String(value ?? "")
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function validEnodes(values: string[]): boolean {
  return values.every((value) => ENODE_PATTERN.test(value) && Number(ENODE_PATTERN.exec(value)?.[2] ?? 0) <= 65535);
}

function validHosts(values: string[]): boolean {
  return values.every((value) => IP_OR_HOST_PATTERN.test(value));
}

export function validateNodeBuildRequest(input: NodeBuildRequest): { ok: true; normalized: Required<Pick<NodeBuildRequest, "engine" | "roles">> & Record<string, any> } | { ok: false; error: string } {
  const engine = input.engine === "guardian" ? "guardian" : "explorer";
  const rawRoles = Array.isArray(input.roles) ? input.roles : input.roles ? [String(input.roles)] : [];
  const roles = Array.from(new Set(rawRoles.map((role) => String(role).trim().toLowerCase()).filter(Boolean)));

  if (!roles.length) return { ok: false, error: "Select at least one node role to build." };
  const allowed = engine === "explorer" ? EXPLORER_ROLES : GUARDIAN_ROLES;
  for (const role of roles) {
    if (!(allowed as readonly string[]).includes(role)) {
      return { ok: false, error: `Role '${role}' is not supported by the ${engine} engine.` };
    }
  }
  if (engine === "explorer" && roles.length > 1) {
    return { ok: false, error: "gyds-explorer node-setup.sh installs ONE node per server. Select one role, or use the guardian engine for multiple local roles." };
  }
  if (roles.includes("all") && roles.length > 1) {
    return { ok: false, error: "The 'all' role already includes every guardian local node; do not combine it with other roles." };
  }

  const mainNodeEnode = String(input.mainNodeEnode ?? "").trim();
  const enodeUrls = parseList(input.enodeUrls);
  const fullNodeEnodes = parseList(input.fullNodeEnodes);
  const allEnodes = [...enodeUrls, ...fullNodeEnodes, ...(mainNodeEnode ? [mainNodeEnode] : [])];
  if (allEnodes.length && !validEnodes(allEnodes)) {
    return { ok: false, error: "Enode URLs must look like enode://<128 hex chars>@<host>:<port>." };
  }

  let mainNodeIp = String(input.mainNodeIp ?? "").trim();
  if (!mainNodeIp && mainNodeEnode) mainNodeIp = parseEnodeHost(mainNodeEnode) ?? "";
  if (mainNodeIp && !IP_OR_HOST_PATTERN.test(mainNodeIp)) return { ok: false, error: "MAIN node IP/host is invalid." };

  let fullNodeIps = parseList(input.fullNodeIps);
  if (!fullNodeIps.length) {
    fullNodeIps = [...new Set(fullNodeEnodes.map(parseEnodeHost).filter((host): host is string => Boolean(host)))];
  }
  if (fullNodeIps.length && !validHosts(fullNodeIps)) return { ok: false, error: "FULL node IP/host list is invalid." };

  const nodeName = String(input.nodeName ?? "").trim();
  if (nodeName && !NODE_NAME_PATTERN.test(nodeName)) return { ok: false, error: "Node name may only contain letters, digits, dots, underscores and dashes (max 40)." };
  const adminWallet = String(input.adminWallet ?? "").trim();
  if (adminWallet && !EVM_ADDRESS_PATTERN.test(adminWallet)) return { ok: false, error: "Admin wallet must be a valid 0x EVM address." };
  const validatorAddress = String(input.validatorAddress ?? "").trim();
  if (validatorAddress && !EVM_ADDRESS_PATTERN.test(validatorAddress)) return { ok: false, error: "Validator address must be a valid 0x EVM address." };

  let genesisFile = String(input.genesisFile ?? "").trim();
  if (genesisFile) {
    if (!path.isAbsolute(genesisFile) || !genesisFile.endsWith(".json") || /[\r\n\0]/.test(genesisFile) || !fs.existsSync(genesisFile)) {
      return { ok: false, error: "Genesis file must be an existing absolute .json path on the server." };
    }
  }

  const needsMainIp = engine === "explorer" && roles.some((role) => ["full", "rpc", "boost", "validator"].includes(role));
  if (needsMainIp && !mainNodeIp) {
    return { ok: false, error: "MAIN node IP or MAIN node enode URL is required for full/rpc/boost/validator nodes." };
  }
  const needsFullIps = engine === "explorer" && roles.includes("lite");
  if (needsFullIps && !fullNodeIps.length) {
    return { ok: false, error: "FULL node IPs or FULL node enode URLs are required for a lite node." };
  }
  if (engine === "explorer" && !roles.includes("main") && !genesisFile) {
    if (!fs.existsSync("/etc/gyds/genesis.json")) {
      return { ok: false, error: "A genesis file is required for non-MAIN nodes: copy /etc/gyds/genesis.json to this server or provide an absolute genesis.json path." };
    }
  }

  return {
    ok: true,
    normalized: {
      engine,
      roles,
      mainNodeIp,
      mainNodeEnode,
      enodeUrls,
      fullNodeEnodes,
      fullNodeIps,
      genesisFile,
      publicRpc: input.publicRpc === true || input.publicRpc === "true" || input.publicRpc === "yes",
      nodeName,
      adminWallet,
      validatorAddress,
      allLocalNodes: roles.includes("all"),
    },
  };
}

function commandExists(sudoNonInteractive: boolean): boolean {
  if (typeof process.getuid === "function" && process.getuid() === 0) return true;
  if (!sudoNonInteractive) return false;
  const probe = spawnSync("sudo", ["-n", "true"], { stdio: "ignore", timeout: 5_000 });
  return probe.status === 0;
}

function buildSteps(engine: NodeBuildEngine, roles: string[]): Array<{ role: string; script: string; args: string[] }> {
  if (engine === "explorer") {
    const wrapper = findScript("install-node-setup.sh");
    if (!wrapper) throw new Error("public/scripts/install-node-setup.sh was not found on the server.");
    return roles.map((role) => ({ role, script: wrapper, args: [wrapper, role] }));
  }
  const steps: Array<{ role: string; script: string; args: string[] }> = [];
  for (const role of roles) {
    if (role === "all") {
      const script = findScript("install-all-nodes.sh");
      if (!script) throw new Error("public/scripts/install-all-nodes.sh was not found on the server.");
      steps.push({ role, script, args: [script, "--all"] });
      continue;
    }
    const scriptName = role === "litenode"
      ? "install-all-nodes.sh"
      : role === "validator"
        ? "install-validatornode.sh"
        : role === "rpc"
          ? "install-rpcnode.sh"
          : `install-${role}.sh`;
    const script = findScript(scriptName);
    if (!script) throw new Error(`public/scripts/${scriptName} was not found on the server.`);
    steps.push({ role, script, args: role === "litenode" ? [script, "--litenode"] : [script] });
  }
  return steps;
}

function buildEnvironment(norm: Record<string, any>): Record<string, string> {
  const env: Record<string, string> = {};
  if (norm.mainNodeIp) {
    env.MAIN_NODE_IP = norm.mainNodeIp;
    env.GYDS_MAIN_NODE_IP = norm.mainNodeIp;
  }
  if (norm.mainNodeEnode) {
    env.MAIN_NODE_ENODE = norm.mainNodeEnode;
    env.GYDS_MAIN_NODE_ENODE = norm.mainNodeEnode;
  }
  if (norm.fullNodeEnodes.length) env.GYDS_FULL_NODE_ENODES = norm.fullNodeEnodes.join(",");
  if (norm.enodeUrls.length) env.GYDS_NODE_ENODES = norm.enodeUrls.join(",");
  if (norm.fullNodeIps.length) {
    env.FULL_NODE_IPS = norm.fullNodeIps.join(",");
    env.GYDS_FULL_NODE_IPS = norm.fullNodeIps.join(",");
  }
  if (norm.genesisFile) env.GYDS_GENESIS_FILE = norm.genesisFile;
  if (norm.publicRpc) {
    env.PUBLIC_RPC = "yes";
    env.GYDS_PUBLIC_RPC = "yes";
  } else {
    env.PUBLIC_RPC = "no";
    env.GYDS_PUBLIC_RPC = "no";
  }
  if (norm.nodeName) {
    env.GYDS_NODE_SETUP_NAME = norm.nodeName;
    env.NODE_NAME = norm.nodeName;
  }
  if (norm.adminWallet) env.GYDS_NODE_SETUP_ADMIN_WALLET = norm.adminWallet;
  if (norm.validatorAddress) env.GYDS_VALIDATOR_ADDRESS = norm.validatorAddress;
  env.NONINTERACTIVE = "1";
  env.GYDS_NODE_SETUP_REPO = process.env.GYDS_NODE_SETUP_REPO || "https://github.com/hc172808/gyds-explorer.git";
  const bootnodes = [...new Set([...(norm.fullNodeEnodes ?? []), ...(norm.mainNodeEnode ? [norm.mainNodeEnode] : []), ...(norm.enodeUrls ?? [])])];
  if (bootnodes.length) env.GYDS_BOOTSTRAP_NODES = bootnodes.join(",");
  if (norm.fullNodeIps?.length) env.LITE_RPC_ENDPOINTS = norm.fullNodeIps.join(",");
  env.PROJECT_ROOT = appDir();
  return env;
}

function redactLogLine(line: string): string {
  return line
    .replace(/(PASSWORD|SECRET|TOKEN|PRIVATE_KEY)(\s*[=:]\s*)\S+/gi, "$1$2[redacted]")
    .slice(0, 500);
}

function appendLog(job: NodeBuildJob, chunk: Buffer | string, stream: "stdout" | "stderr") {
  const text = chunk.toString();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    job.logs.push(`${stream === "stderr" ? "[stderr] " : ""}${redactLogLine(line)}`);
  }
  if (job.logs.length > 300) job.logs.splice(0, job.logs.length - 300);
}

function runProcess(job: NodeBuildJob, step: NodeBuildJob["steps"][number], command: string, args: string[], env: Record<string, string>, useSudo: boolean): Promise<number> {
  return new Promise((resolve) => {
    const spawnArgs: string[] = [];
    if (useSudo) {
      spawnArgs.push("-n", "env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`));
      spawnArgs.push(command, ...args);
    }
    const executable = useSudo ? "sudo" : command;
    const finalArgs = useSudo ? spawnArgs : args;
    const child = spawn(executable, finalArgs, {
      cwd: appDir(),
      env: useSudo ? { PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: process.env.HOME ?? "/root" } : { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      appendLog(job, "Node build timed out after 30 minutes.", "stderr");
      child.kill("SIGTERM");
    }, 30 * 60_000);
    child.stdout?.on("data", (chunk) => appendLog(job, chunk, "stdout"));
    child.stderr?.on("data", (chunk) => appendLog(job, chunk, "stderr"));
    child.on("error", (error) => {
      clearTimeout(timer);
      appendLog(job, `Failed to start build: ${error.message}`, "stderr");
      resolve(127);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
}

async function executeJob(job: NodeBuildJob, norm: Record<string, any>) {
  const env = buildEnvironment(norm);
  const useSudo = !(typeof process.getuid === "function" && process.getuid() === 0);
  if (useSudo && !commandExists(true)) {
    job.status = "failed";
    job.error = "The dashboard process cannot run sudo non-interactively. Run the generated commands on the node server from INSTALL_MODES_GUIDE.md, or allow passwordless sudo for the dashboard user.";
    appendLog(job, job.error, "stderr");
    job.finishedAt = new Date().toISOString();
    activeJobId = null;
    return;
  }
  const steps = buildSteps(job.engine, job.roles);
  job.steps = steps.map((step) => ({ role: step.role, command: `${path.basename(step.script)} ${step.args.slice(1).join(" ")}`.trim(), status: "pending", exitCode: null }));
  try {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const stepState = job.steps[i];
      job.currentRole = step.role;
      stepState.status = "running";
      appendLog(job, `▶ Building ${step.role} (${job.engine})...`, "stdout");
      const exitCode = await runProcess(job, stepState, "bash", step.args, env, useSudo);
      stepState.exitCode = exitCode;
      if (exitCode !== 0) {
        stepState.status = "failed";
        job.status = "failed";
        job.exitCode = exitCode;
        job.error = `${step.role} build failed with exit code ${exitCode}.`;
        appendLog(job, job.error, "stderr");
        job.finishedAt = new Date().toISOString();
        activeJobId = null;
        return;
      }
      stepState.status = "succeeded";
      appendLog(job, `✓ ${step.role} build finished.`, "stdout");
    }
    // Register the installed local node(s) with the dashboard database.
    const registerScript = findScript("register-local-nodes.sh");
    if (registerScript) {
      const registerEnv = { ...env, APP_DIR: appDir() };
      const exitCode = await runProcess(job, { role: "register", command: "register-local-nodes.sh" } as any, "bash", [registerScript], registerEnv, useSudo);
      appendLog(job, exitCode === 0 ? "Local node registration completed." : "Local node registration did not complete.", exitCode === 0 ? "stdout" : "stderr");
    }
    job.status = "succeeded";
    job.exitCode = 0;
    job.finishedAt = new Date().toISOString();
    activeJobId = null;
  } catch (error: any) {
    job.status = "failed";
    job.error = error?.message ?? "Node build failed.";
    appendLog(job, job.error, "stderr");
    job.finishedAt = new Date().toISOString();
    activeJobId = null;
  }
}

function writeEnvUpdates(updates: Record<string, string>) {
  const envPath = path.resolve(process.env.APP_ENV_FILE || ".env");
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  for (const [key, value] of Object.entries(updates)) {
    const safeValue = String(value ?? "").replace(/[\r\n]/g, "");
    process.env[key] = safeValue;
    const regex = new RegExp(`^${key}=.*$`, "m");
    if (regex.test(content)) content = content.replace(regex, `${key}=${safeValue}`);
    else content = `${content}${content.endsWith("\n") || content === "" ? "" : "\n"}${key}=${safeValue}\n`;
  }
  fs.writeFileSync(envPath, content, { mode: 0o600 });
}

export function registerNodeBuilderRoutes(app: any, requireAdmin: any) {
  app.get("/api/admin/nodes/builder", requireAdmin, (_req: any, res: any) => {
    const root = typeof process.getuid === "function" && process.getuid() === 0;
    const hasSudo = root || commandExists(true);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      running: activeJobId !== null,
      currentJob: jobs.find((job) => job.id === activeJobId) ?? null,
      jobs: [...jobs].reverse().slice(0, 20),
      capabilities: {
        root,
        sudoNonInteractive: hasSudo,
        explorerRoles: [...EXPLORER_ROLES],
        guardianRoles: [...GUARDIAN_ROLES],
        oneNodePerServer: true,
        appDir: appDir(),
      },
      settings: {
        mainNodeEnode: process.env.GYDS_MAIN_NODE_ENODE || process.env.MAIN_NODE_ENODE || "",
        mainNodeIp: process.env.GYDS_MAIN_NODE_IP || process.env.MAIN_NODE_IP || "",
        nodeEnodes: process.env.GYDS_NODE_ENODES || "",
        fullNodeEnodes: process.env.GYDS_FULL_NODE_ENODES || "",
        fullNodeIps: process.env.GYDS_FULL_NODE_IPS || process.env.FULL_NODE_IPS || "",
        genesisFile: process.env.GYDS_GENESIS_FILE || "",
        rpcUrls: {
          GYDS_GENESIS_RPC_URL: process.env.GYDS_GENESIS_RPC_URL || "",
          GYDS_MAIN_NODE_RPC_URL: process.env.GYDS_MAIN_NODE_RPC_URL || "",
          GYDS_NODE_RPC_URLS: process.env.GYDS_NODE_RPC_URLS || "",
          GYDS_FULLNODE_RPC_URLS: process.env.GYDS_FULLNODE_RPC_URLS || "",
          GYDS_LITENODE_RPC_URLS: process.env.GYDS_LITENODE_RPC_URLS || "",
          GYDS_RPC_NODE_URLS: process.env.GYDS_RPC_NODE_URLS || "",
          GYDS_BOOSTNODE_RPC_URLS: process.env.GYDS_BOOSTNODE_RPC_URLS || "",
          GYDS_VALIDATOR_RPC_URLS: process.env.GYDS_VALIDATOR_RPC_URLS || "",
        },
      },
    });
  });

  app.post("/api/admin/nodes/builder/settings", requireAdmin, (req: any, res: any) => {
    try {
      const updates: Record<string, string> = {};
      const textKeys = [
        "GYDS_MAIN_NODE_ENODE", "GYDS_MAIN_NODE_IP", "GYDS_NODE_ENODES",
        "GYDS_FULL_NODE_ENODES", "GYDS_FULL_NODE_IPS", "GYDS_GENESIS_FILE",
        "GYDS_GENESIS_RPC_URL", "GYDS_MAIN_NODE_RPC_URL", "GYDS_NODE_RPC_URLS",
        "GYDS_FULLNODE_RPC_URLS", "GYDS_LITENODE_RPC_URLS", "GYDS_RPC_NODE_URLS",
        "GYDS_BOOSTNODE_RPC_URLS", "GYDS_VALIDATOR_RPC_URLS",
      ];
      for (const key of textKeys) {
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, key)) {
          const value = String(req.body[key] ?? "").trim();
          if (/[\r\n\0;`$|]/.test(value)) return res.status(400).json({ error: `${key} contains invalid characters.` });
          if (key.endsWith("_ENODE") && value && !ENODE_PATTERN.test(value)) {
            return res.status(400).json({ error: `${key} must be a valid enode:// URL.` });
          }
          if (key === "GYDS_NODE_ENODES" || key === "GYDS_FULL_NODE_ENODES") {
            const entries = parseList(value);
            if (entries.length && !validEnodes(entries)) return res.status(400).json({ error: `${key} must contain only valid enode:// URLs.` });
          }
          if (key.endsWith("RPC_URLS") || key.endsWith("_RPC_URL")) {
            for (const url of parseList(value)) {
              if (!/^https?:\/\/[^\s]+$/i.test(url)) return res.status(400).json({ error: `${key} must contain only http(s) RPC URLs.` });
            }
          }
          updates[key] = value;
        }
      }
      writeEnvUpdates(updates);
      res.json({ ok: true, updated: Object.keys(updates) });
    } catch (error: any) {
      res.status(500).json({ error: error?.message ?? "Could not save node settings." });
    }
  });

  app.post("/api/admin/nodes/build", requireAdmin, async (req: any, res: any) => {
    const user = req.user as any;
    if (!(user?._isAdmin || user?._isFounder)) return res.status(403).json({ error: "Admin or founder access required." });
    if (activeJobId) return res.status(409).json({ error: "Another node build is already running.", jobId: activeJobId });
    const validation = validateNodeBuildRequest(req.body ?? {});
    if (!validation.ok) return res.status(400).json({ error: validation.error });
    try {
      const norm = validation.normalized;
      const steps = buildSteps(norm.engine, norm.roles);
      const job: NodeBuildJob = {
        id: randomUUID(),
        status: "queued",
        engine: norm.engine,
        roles: norm.roles,
        currentRole: null,
        steps: steps.map((step) => ({ role: step.role, command: `${path.basename(step.script)} ${step.args.slice(1).join(" ")}`.trim(), status: "pending", exitCode: null })),
        startedAt: new Date().toISOString(),
        finishedAt: null,
        exitCode: null,
        logs: [],
        error: null,
      };
      jobs.push(job);
      if (jobs.length > 25) jobs.shift();
      activeJobId = job.id;
      res.status(202).json({ id: job.id, job });
      job.status = "running";
      void executeJob(job, norm);
    } catch (error: any) {
      res.status(503).json({ error: error?.message ?? "Node builder is unavailable." });
    }
  });

  app.get("/api/admin/nodes/build/:id", requireAdmin, (req: any, res: any) => {
    const job = jobs.find((entry) => entry.id === req.params.id);
    if (!job) return res.status(404).json({ error: "Build job not found." });
    res.setHeader("Cache-Control", "no-store");
    res.json(job);
  });
}
