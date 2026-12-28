import { useEffect, useState } from 'react';
import { GlassCard } from '@/components/ui/GlassCard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/contexts/AuthContext';
import { Server, Globe, Smartphone, Network, Copy, Check, Terminal, Zap, CheckCircle2, Loader2, PlusCircle, Blocks, Shield, AlertTriangle } from 'lucide-react';

type NodeType = 'genesis' | 'bootnode' | 'fullnode' | 'litenode' | 'rpcnode' | 'boostnode' | 'validatornode' | 'termux';

interface NodeOption {
  id: NodeType;
  label: string;
  desc: string;
  icon: typeof Server;
  ports: string;
  needsRoot: boolean;
  founderOnly?: boolean;
}

const NODE_OPTIONS: NodeOption[] = [
  {
    id: 'genesis',
    label: 'Genesis Node',
    desc: 'FOUNDER ONLY — creates the blockchain from block 0. Run this ONCE on your primary server.',
    icon: Blocks,
    ports: 'P2P TCP 30300; RPC/WS 8544 via HTTPS',
    needsRoot: true,
    founderOnly: true,
  },
  {
    id: 'bootnode',
    label: 'Boot Node',
    desc: 'Peer discovery only — no mining, no RPC. Run 2-3 of these for network health.',
    icon: Network,
    ports: 'P2P TCP 30303',
    needsRoot: true,
  },
  {
    id: 'fullnode',
    label: 'Full Node',
    desc: 'Full node with PoS consensus, mining and RPC. High storage required.',
    icon: Server,
    ports: 'P2P TCP 30303; RPC/WS 8545 via HTTPS',
    needsRoot: true,
  },
  {
    id: 'rpcnode',
    label: 'RPC Node',
    desc: 'Public-facing RPC endpoint. Includes nginx reverse proxy with rate limiting.',
    icon: Globe,
    ports: 'P2P TCP 30305; RPC/WS 8545 via HTTPS',
    needsRoot: true,
  },
  {
    id: 'validatornode',
    label: 'Validator Node',
    desc: 'PoS validator — requires 10,000 GYDS staked. Earns block rewards.',
    icon: Shield,
    ports: 'P2P TCP 30306; RPC/WS 8547 via HTTPS',
    needsRoot: true,
  },
  {
    id: 'litenode',
    label: 'Lite Node',
    desc: 'Cache + wallet. Talks to public RPC. Connects via WireGuard VPN. Runs as your user.',
    icon: Server,
    ports: 'P2P TCP 30303; API 8545 via HTTPS',
    needsRoot: false,
  },
  {
    id: 'boostnode',
    label: 'Boost Node',
    desc: 'High-performance relay node. Boosts network throughput and peer connectivity.',
    icon: Zap,
    ports: 'P2P TCP 30304; RPC/WS 8547 via HTTPS',
    needsRoot: true,
  },
  {
    id: 'termux',
    label: 'Mobile (Termux)',
    desc: 'Android phone lite node via Termux. No root required.',
    icon: Smartphone,
    ports: 'n/a',
    needsRoot: false,
  },
];

const INSTALL_SCRIPTS: Record<NodeType, string> = {
  genesis:       'install-genesis.sh',
  bootnode:      'install-bootnode.sh',
  fullnode:      'install-fullnode.sh',
  rpcnode:       'install-rpcnode.sh',
  validatornode: 'install-validatornode.sh',
  litenode:      'install-litenode.sh',
  boostnode:     'install-boostnode.sh',
  termux:        'install-termux.sh',
};

const NODE_RPC_PORTS: Partial<Record<NodeType, number>> = {
  genesis: 8544,
  fullnode: 8545,
  rpcnode: 8547,
  boostnode: 8547,
  validatornode: 8547,
  litenode: 8549,
};

const NODE_SCRIPTS_URL = 'https://raw.githubusercontent.com/hc172808/guardian-chain/main/public/scripts';
const NODE_SCRIPTS_SOURCE_PATTERN = /^[A-Za-z0-9._:/@-]{1,300}$/;
// Roles supported by gyds-explorer's node-setup.sh (NODE_TYPE=main|full|lite|rpc|boost|validator).
const EXTERNAL_NODE_TYPES: Partial<Record<NodeType, string>> = {
  genesis: 'main',
  fullnode: 'full',
  litenode: 'lite',
  rpcnode: 'rpc',
  boostnode: 'boost',
  validatornode: 'validator',
};

// Shared bash prelude for install/uninstall commands. The default source is the
// guardian-chain scripts; an optional source (for example hc172808/gyds-explorer)
// is resolved from a GitHub repo, a raw URL, or the local checkout fallback.
const buildScriptFetchPrelude = (customSource: string): string[] => {
  const source = NODE_SCRIPTS_SOURCE_PATTERN.test(customSource) ? customSource : '';
  return [
    '# Fetch GYDSchain installer scripts; an optional custom repository is used when configured.',
    'set -euo pipefail',
    'PROJECT_ROOT="${PROJECT_ROOT:-$PWD}"',
    'export PROJECT_ROOT',
    `DEFAULT_NODE_SCRIPTS_URL="${NODE_SCRIPTS_URL}"`,
    `CUSTOM_NODE_SCRIPTS_SOURCE="\${GYDS_NODE_SCRIPTS_URL:-${source}}"`,
    'NODE_SCRIPTS_URL="${CUSTOM_NODE_SCRIPTS_SOURCE:-$DEFAULT_NODE_SCRIPTS_URL}"',
    'SCRIPT_CACHE_DIR="$(mktemp -d)"',
    'chmod 755 "$SCRIPT_CACHE_DIR"',
    'trap \'rm -rf "$SCRIPT_CACHE_DIR"\' EXIT',
    'REPO_SCRIPTS_DIR=""',
    'EXTERNAL_NODE_SETUP=""',
    'node_script_bases() {',
    '  local spec="$1" repo="" branch="main" owner name',
    '  case "$spec" in',
    '    *raw.githubusercontent.com*) printf \'%s\\n\' "${spec%/}"; return 0 ;;',
    '    http://*|https://*)',
    '      case "$spec" in',
    '        *github.com/*) repo="${spec#*github.com/}" ;;',
    '        *) printf \'%s\\n\' "${spec%/}"; return 0 ;;',
    '      esac',
    '      ;;',
    '    */*) repo="$spec" ;;',
    '    *) return 0 ;;',
    '  esac',
    '  repo="${repo%.git}"',
    '  repo="${repo%/}"',
    '  if [[ "$repo" == *@* ]]; then branch="${repo##*@}"; repo="${repo%@*}"; fi',
    '  owner="${repo%%/*}"',
    '  name="${repo#*/}"',
    '  name="${name%%/*}"',
    '  [[ -n "$owner" && -n "$name" ]] || return 0',
    '  printf \'%s\\n\' \\',
    '    "https://raw.githubusercontent.com/${owner}/${name}/${branch}/public/scripts" \\',
    '    "https://raw.githubusercontent.com/${owner}/${name}/${branch}/scripts" \\',
    '    "https://raw.githubusercontent.com/${owner}/${name}/${branch}"',
    '}',
    'prepare_repo_scripts() {',
    '  local spec="$1" repo="" branch="main" owner name dir candidate',
    '  [[ -n "$REPO_SCRIPTS_DIR" ]] && return 0',
    '  repo="${spec%.git}"',
    '  repo="${repo%/}"',
    '  case "$repo" in',
    '    http://*|https://*) case "$repo" in *github.com/*) repo="${repo#*github.com/}" ;; *) return 1 ;; esac ;;',
    '  esac',
    '  [[ "$repo" == */* ]] || return 1',
    '  if [[ "$repo" == *@* ]]; then branch="${repo##*@}"; repo="${repo%@*}"; fi',
    '  owner="${repo%%/*}"',
    '  name="${repo#*/}"',
    '  name="${name%%/*}"',
    '  [[ -n "$owner" && -n "$name" ]] || return 1',
    '  command -v git >/dev/null 2>&1 || return 1',
    '  dir="$SCRIPT_CACHE_DIR/repo"',
    '  git clone --quiet --depth 1 --branch "$branch" "https://github.com/${owner}/${name}.git" "$dir" >/dev/null 2>&1 || return 1',
    '  for candidate in "$dir/public/scripts" "$dir/scripts" "$dir"; do',
    '    if [[ -f "$candidate/install-fullnode.sh" || -f "$candidate/install-litenode.sh" || -f "$candidate/install-bootnode.sh" || -f "$candidate/node-setup.sh" ]]; then',
    '      REPO_SCRIPTS_DIR="$candidate"',
    '      [[ -f "$candidate/node-setup.sh" ]] && EXTERNAL_NODE_SETUP="$candidate/node-setup.sh"',
    '      return 0',
    '    fi',
    '  done',
    '  candidate="$(find "$dir" -type f \\( -name install-fullnode.sh -o -name install-litenode.sh -o -name install-bootnode.sh -o -name node-setup.sh \\) 2>/dev/null | head -n 1)"',
    '  [[ -n "$candidate" ]] || return 1',
    '  REPO_SCRIPTS_DIR="$(dirname "$candidate")"',
    '  [[ "$(basename "$candidate")" == "node-setup.sh" ]] && EXTERNAL_NODE_SETUP="$candidate"',
    '  return 0',
    '}',
    'fetch_node_script() {',
    '  local name="$1" destination="$SCRIPT_CACHE_DIR/$1" local_script="$PROJECT_ROOT/public/scripts/$1" base',
    '  if [[ -n "$REPO_SCRIPTS_DIR" && -f "$REPO_SCRIPTS_DIR/$name" ]]; then',
    '    cp "$REPO_SCRIPTS_DIR/$name" "$destination"',
    '    chmod 644 "$destination"',
    '    printf \'Fetched %s from cloned repository\\n\' "$name" >&2',
    '    printf \'%s\\n\' "$destination"',
    '    return 0',
    '  fi',
    '  while IFS= read -r base; do',
    '    [[ -n "$base" ]] || continue',
    '    if command -v curl >/dev/null 2>&1 && curl -fsSL --connect-timeout 5 --max-time 15 "$base/$name" -o "$destination" 2>/dev/null; then',
    '      chmod 644 "$destination"',
    '      printf \'Fetched %s from GitHub\\n\' "$name" >&2',
    '      printf \'%s\\n\' "$destination"',
    '      return 0',
    '    fi',
    '  done < <(node_script_bases "$NODE_SCRIPTS_URL")',
    '  if [[ -f "$local_script" ]]; then',
    '    cp "$local_script" "$destination"',
    '    chmod 644 "$destination"',
    '    printf \'GitHub unavailable; using local %s\\n\' "$name" >&2',
    '    printf \'%s\\n\' "$destination"',
    '    return 0',
    '  fi',
    '  printf \'Could not fetch %s and no local copy exists at %s\\n\' "$name" "$local_script" >&2',
    '  return 1',
    '}',
    'prepare_repo_scripts "$NODE_SCRIPTS_URL" >/dev/null 2>&1 || true',
    'if [[ -z "$EXTERNAL_NODE_SETUP" ]]; then',
    '  fetch_node_script node-network.sh >/dev/null',
    '  fetch_node_script node-profile.sh >/dev/null',
    '  fetch_node_script node-source-preflight.sh >/dev/null',
    '  fetch_node_script apt-helpers.sh >/dev/null',
    'fi',
    'if [[ -n "$EXTERNAL_NODE_SETUP" ]]; then',
    '  printf \'Using node-setup.sh from the selected node scripts repository\\n\' >&2',
    'fi',
    '',
  ];
};

export function NodeInstaller() {
  const [selected, setSelected] = useState<Record<NodeType, boolean>>({
    genesis: false, bootnode: false, fullnode: false, litenode: false,
    rpcnode: false, boostnode: false, validatornode: false, termux: false,
  });
  const [enableMining, setEnableMining]   = useState(true);
  const [blockTime, setBlockTime]         = useState('120');
  const [wgEndpoint, setWgEndpoint]       = useState('vpn.netlifegy.com:51820');
  const [genesisBootstrap, setGenesisBootstrap] = useState('');
  const [copied, setCopied]               = useState<string | null>(null);
  // Registration form state
  const [nodeIp, setNodeIp]               = useState('');
  const [nodeHostname, setNodeHostname]   = useState('');
  const [nodeRpcPort, setNodeRpcPort]     = useState('');
  const [nodeWgKey, setNodeWgKey]         = useState('');
  const [nodeVpnIp, setNodeVpnIp]         = useState('');
  const [installTarget, setInstallTarget] = useState<'remote' | 'localhost'>('remote');
  const [useNodeSetupRemote, setUseNodeSetupRemote] = useState(true);
  const [useNodeSetupLocal, setUseNodeSetupLocal]   = useState(false);
  const [exposeRemoteRpc, setExposeRemoteRpc]       = useState(true);
  const [registering, setRegistering]     = useState(false);
  const [registered, setRegistered]       = useState<string[]>([]);
  const [nodeScriptsSource, setNodeScriptsSource] = useState('');
  const [nodeScriptsSourceError, setNodeScriptsSourceError] = useState('');
  const { toast } = useToast();
  const { user } = useAuth();

  useEffect(() => {
    let cancelled = false;
    fetch('/api/admin/server-config', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const saved = data?.values?.GYDS_NODE_SCRIPTS_URL;
        if (!cancelled && typeof saved === 'string' && NODE_SCRIPTS_SOURCE_PATTERN.test(saved)) {
          setNodeScriptsSource(saved);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const updateNodeScriptsSource = (value: string) => {
    setNodeScriptsSource(value);
    const trimmed = value.trim();
    setNodeScriptsSourceError(
      trimmed && !NODE_SCRIPTS_SOURCE_PATTERN.test(trimmed)
        ? 'Use only letters, digits, . _ : / @ - (for example hc172808/gyds-explorer).'
        : '',
    );
  };
  const customNodeScriptsSource = nodeScriptsSourceError ? '' : nodeScriptsSource.trim();
  const preferExternalNodeSetup = Boolean(customNodeScriptsSource) &&
    (installTarget === 'remote' ? useNodeSetupRemote : useNodeSetupLocal);
  const defaultRpcPortFor = (id: NodeType): number => {
    if (preferExternalNodeSetup && EXTERNAL_NODE_TYPES[id]) return 8545;
    return NODE_RPC_PORTS[id] ?? 8545;
  };

  const anySelected = Object.values(selected).some(Boolean);
  const selectedNodes = NODE_OPTIONS.filter(n => selected[n.id]);

  const toggle = (id: NodeType) =>
    setSelected((s) => ({ ...s, [id]: !s[id] }));

  const buildBashCommand = (): string => {
    const lines: string[] = [
      ...buildScriptFetchPrelude(customNodeScriptsSource),
    ];
    selectedNodes.forEach(n => {
      lines.push(`# ── Install ${n.label}`);
      if (n.id === 'termux') {
        lines.push(`# Requires the node source checkout on the Android device.`);
        lines.push(`SCRIPT_PATH="$(fetch_node_script ${INSTALL_SCRIPTS[n.id]})"`);
        lines.push(`PROJECT_ROOT="$PROJECT_ROOT" bash "$SCRIPT_PATH"`);
        lines.push('');
        return;
      }
      const envCommand = n.needsRoot ? 'sudo env' : 'env';
      const emitBundledInstall = () => {
        lines.push(`SCRIPT_PATH="$(fetch_node_script ${INSTALL_SCRIPTS[n.id]})"`);
        if (n.id === 'genesis') {
          lines.push(`${envCommand} PROJECT_ROOT="$PROJECT_ROOT" CHAIN_ID=198282 STORAGE_SIZE=500 bash "$SCRIPT_PATH"`);
        } else {
          lines.push(`${envCommand} PROJECT_ROOT="$PROJECT_ROOT" BLOCK_TIME=${blockTime} ENABLE_MINING=${enableMining} WG_SERVER_ENDPOINT=${wgEndpoint} \\`);
          if (genesisBootstrap && (n.id === 'fullnode' || n.id === 'validatornode' || n.id === 'bootnode')) {
            lines.push(`  GYDS_BOOTSTRAP_NODES="${genesisBootstrap}" \\`);
          }
          lines.push(`  bash "$SCRIPT_PATH"`);
        }
      };
      const externalType = EXTERNAL_NODE_TYPES[n.id];
      if (externalType && preferExternalNodeSetup) {
        const exposeForRemote = installTarget === 'remote' && exposeRemoteRpc;
        const publicRpcEnv = exposeForRemote ? ' PUBLIC_RPC=yes' : '';
        lines.push('if [[ -n "$EXTERNAL_NODE_SETUP" ]]; then');
        lines.push(`  # ${n.label}: run node-setup.sh from ${customNodeScriptsSource}${exposeForRemote ? ' with PUBLIC_RPC=yes for remote dashboard monitoring' : ''}.`);
        lines.push(`  sudo env NODE_TYPE=${externalType}${publicRpcEnv} bash "$EXTERNAL_NODE_SETUP"`);
        lines.push('else');
        emitBundledInstall();
        lines.push('fi');
      } else {
        if (customNodeScriptsSource && installTarget === 'localhost' && EXTERNAL_NODE_TYPES[n.id]) {
          lines.push('# Localhost node: using the bundled guardian-chain installer (node-setup.sh is optional and not selected).');
        } else if (n.id === 'bootnode' && customNodeScriptsSource) {
          lines.push('# Bootnode uses the bundled guardian-chain script; node-setup.sh has no bootnode role.');
        } else if (installTarget === 'remote' && !customNodeScriptsSource) {
          lines.push('# Remote install: set the node scripts source (for example hc172808/gyds-explorer) to use its node-setup.sh.');
        }
        emitBundledInstall();
      }
      lines.push('');
    });
    return lines.join('\n');
  };

  const buildUninstallCommand = (): string => {
    const roles = selectedNodes.map((node) => node.id).join(' ');
    const needsRoot = selectedNodes.some((node) => node.needsRoot);
    return [
      '# Stops and removes selected GYDS node services and binaries; chain data, wallets, configs, and logs are kept.',
      ...buildScriptFetchPrelude(customNodeScriptsSource),
      'SCRIPT_PATH="$(fetch_node_script uninstall-node.sh)"',
      needsRoot
        ? `sudo env NODE_INSTALL_USER="\${SUDO_USER:-$USER}" bash "$SCRIPT_PATH" ${roles}`
        : `NODE_INSTALL_USER="\${SUDO_USER:-$USER}" bash "$SCRIPT_PATH" ${roles}`,
      '',
    ].join('\n');
  };

  const copy = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    setCopied(label);
    toast({ title: 'Copied to clipboard', description: `${label} copied. Paste into your server terminal.` });
    setTimeout(() => setCopied(null), 2000);
  };

  const registerNodes = async () => {
    if (!selectedNodes.length) return;
    setRegistering(true);
    const names: string[] = [];
    const unreachable: string[] = [];
    try {
      for (const n of selectedNodes) {
        if (n.id === 'termux') continue;
        const explicitPort = Number(nodeRpcPort.trim());
        const rpcPort = Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535
          ? explicitPort
          : defaultRpcPortFor(n.id);
        const res = await fetch('/api/nodes', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            nodeType: n.id,
            ipAddress: nodeIp.trim() || null,
            hostname: nodeHostname.trim() || null,
            rpcPort,
            vpnIp: nodeVpnIp.trim() || null,
            wireguardPublicKey: nodeWgKey.trim() || null,
            enableMining,
            blockTime: parseInt(blockTime) || 120,
            wgEndpoint,
          }),
        });
        const result = await res.json().catch(() => ({}));
        if (res.ok) {
          names.push(n.label);
          if (result.probe && !result.probe.online) {
            unreachable.push(`${n.label}: ${result.probe.error ?? 'RPC unreachable'}`);
          }
        }
      }
      setRegistered(names);
      toast({
        title: `${names.length} node${names.length > 1 ? 's' : ''} registered`,
        description: unreachable.length
          ? `${names.join(', ')} saved; unreachable from this server: ${unreachable.join('; ')}. Check RPC binding, firewall, and LAN reachability.`
          : `${names.join(', ')} — now visible in the Approve Nodes tab.`,
        variant: unreachable.length ? 'destructive' : undefined,
      });
    } catch (e: any) {
      toast({ title: 'Registration failed', description: e.message, variant: 'destructive' });
    } finally {
      setRegistering(false);
    }
  };

  const CopyBtn = ({ text, label }: { text: string; label: string }) => (
    <Button
      size="sm"
      variant="outline"
      onClick={() => copy(text, label)}
      className="gap-2"
    >
      {copied === label ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
      {copied === label ? 'Copied' : 'Copy'}
    </Button>
  );

  return (
    <div className="space-y-4" data-testid="panel-node-installer">

      {/* Node type selector */}
      <GlassCard className="p-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="p-3 rounded-lg bg-primary/20">
            <Server className="h-6 w-6 text-primary" />
          </div>
          <div>
            <h3 className="font-semibold text-lg">Node Installer</h3>
            <p className="text-sm text-muted-foreground">
              Pick node types → choose install method → copy the command to your server.
            </p>
          </div>
        </div>

        <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
          {NODE_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const on = selected[opt.id];
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => toggle(opt.id)}
                data-testid={`button-toggle-${opt.id}`}
                className={`text-left p-4 rounded-lg border-2 transition-all ${
                  opt.founderOnly
                    ? on ? 'border-yellow-500 bg-yellow-500/10' : 'border-yellow-500/40 bg-secondary/30 hover:border-yellow-500/70'
                    : on ? 'border-primary bg-primary/10' : 'border-border bg-secondary/30 hover:border-primary/40'
                }`}
              >
                <div className="flex items-start gap-3">
                  <Icon className={`h-5 w-5 mt-0.5 ${on ? (opt.founderOnly ? 'text-yellow-400' : 'text-primary') : 'text-muted-foreground'}`} />
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium" data-testid={`label-${opt.id}`}>{opt.label}</span>
                      {on && <Badge variant="default" className="text-xs">selected</Badge>}
                      {opt.needsRoot && <Badge variant="outline" className="text-xs">root</Badge>}
                      {opt.founderOnly && <Badge className="text-xs bg-yellow-500/20 text-yellow-400 border-yellow-500/30">founder only</Badge>}
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">{opt.desc}</p>
                    <p className="text-xs text-muted-foreground mt-1">Ports: {opt.ports}</p>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </GlassCard>

      {/* Node script source policy and node settings */}
      <GlassCard className="p-6 space-y-4">
        <h4 className="font-medium">Node scripts and local source</h4>
        <div className="space-y-2">
          <Label>Node scripts source (optional)</Label>
          <Input
            value={nodeScriptsSource}
            onChange={e => updateNodeScriptsSource(e.target.value)}
            placeholder="hc172808/gyds-explorer"
            data-testid="input-node-scripts-source"
            className="font-mono text-sm"
          />
          <p className="text-xs text-muted-foreground">
            Leave blank to use the bundled guardian-chain scripts. Enter a GitHub owner/repo (for example <code>hc172808/gyds-explorer</code>), a GitHub repo URL, or a raw scripts base URL; add <code>@branch</code> to pick a branch. The same value can be saved permanently in Admin → Server Config.
          </p>
          {nodeScriptsSourceError && (
            <p className="text-xs text-destructive" data-testid="error-node-scripts-source">{nodeScriptsSourceError}</p>
          )}
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <Label>Where will you run the node command?</Label>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant={installTarget === 'remote' ? 'default' : 'outline'}
                onClick={() => setInstallTarget('remote')}
                data-testid="button-target-remote"
              >
                Remote server
              </Button>
              <Button
                type="button"
                size="sm"
                variant={installTarget === 'localhost' ? 'default' : 'outline'}
                onClick={() => setInstallTarget('localhost')}
                data-testid="button-target-localhost"
              >
                This server (localhost)
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Remote nodes use <code>node-setup.sh</code> from the node scripts source when it provides one. Localhost nodes use the bundled guardian-chain installers by default, with <code>node-setup.sh</code> as an option below. Run localhost commands from the project checkout (for example <code>/var/www/gydschain</code>).
            </p>
          </div>
          <div className="space-y-3">
            {customNodeScriptsSource ? (
              installTarget === 'remote' ? (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <Label className="text-xs">Use node-setup.sh for remote nodes</Label>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        Runs <code>NODE_TYPE=main|full|lite|rpc|boost|validator</code> from <code>{customNodeScriptsSource}</code>.
                      </p>
                    </div>
                    <Switch checked={useNodeSetupRemote} onCheckedChange={setUseNodeSetupRemote} data-testid="switch-use-node-setup-remote" />
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <Label className="text-xs">Expose RPC publicly for dashboard monitoring</Label>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        Passes <code>PUBLIC_RPC=yes</code> (opens RPC 8545 / WS 8546) so this dashboard can add the remote node by URL such as <code>http://SERVER_IP:8545</code>. Allow those ports in the cloud firewall too. <code>node-setup.sh</code> keeps main/genesis and validator RPC on 127.0.0.1 only.
                      </p>
                    </div>
                    <Switch checked={exposeRemoteRpc} onCheckedChange={setExposeRemoteRpc} data-testid="switch-expose-remote-rpc" />
                  </div>
                </>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <Label className="text-xs">Use node-setup.sh for this localhost node (optional)</Label>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      Off: bundled guardian-chain installers (genesis 8544, fullnode 8545, rpc/validator/boost 8547, lite 8549, RPC on 127.0.0.1). On: gyds-explorer <code>node-setup.sh</code> (RPC 8545, local 127.0.0.1 probing works from this dashboard).
                    </p>
                  </div>
                  <Switch checked={useNodeSetupLocal} onCheckedChange={setUseNodeSetupLocal} data-testid="switch-use-node-setup-local" />
                </div>
              )
            ) : (
              <p className="text-xs text-muted-foreground rounded-lg border border-border/40 p-3">
                Set the Node scripts source above (for example <code>hc172808/gyds-explorer</code>) to use its <code>node-setup.sh</code> for remote nodes. Without it, remote installs use the bundled guardian-chain scripts and need a local project checkout on the node server.
              </p>
            )}
          </div>
        </div>
        <div className="rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm text-muted-foreground" data-testid="notice-local-node-source">
          Installer scripts are fetched from <code>hc172808/guardian-chain/public/scripts</code> (or the optional source above, such as <code>hc172808/gyds-explorer</code>) first, then use the local script if GitHub is unavailable. Repositories containing <code>node-setup.sh</code> are used as the optional external installer described above; otherwise guardian-chain <code>install-*.sh</code> scripts build from the source bundled in this project. Review <code>nodes-requirements.md</code> before using these sources on a public network.
        </div>

        {/* Genesis warning */}
        {selected.genesis && (
          <div className="flex items-start gap-3 p-3 rounded-lg bg-yellow-500/10 border border-yellow-500/30">
            <AlertTriangle className="h-5 w-5 text-yellow-400 shrink-0 mt-0.5" />
            <div className="text-sm text-yellow-300 space-y-1">
              <p className="font-semibold">Genesis node — run this ONCE on your primary server.</p>
              <p className="text-xs text-yellow-400/80">It creates block 0 of the GYDSchain (Chain ID 198282). All other nodes must connect to the genesis node's enode address as their bootstrap peer.</p>
              <p className="text-xs text-yellow-400/80">After the genesis node starts, get its enode with: <code className="bg-black/30 px-1 rounded">curl http://localhost:8544 -d '&#123;"method":"net_enode","id":1&#125;'</code></p>
            </div>
          </div>
        )}

        {/* Common config */}
        <div className="grid md:grid-cols-3 gap-4 pt-2">
          <div className="space-y-2">
            <Label>Block time (seconds)</Label>
            <Input
              type="number"
              value={blockTime}
              onChange={e => setBlockTime(e.target.value)}
              data-testid="input-block-time"
            />
          </div>
          <div className="space-y-2">
            <Label>WireGuard server endpoint</Label>
            <Input
              value={wgEndpoint}
              onChange={e => setWgEndpoint(e.target.value)}
              placeholder="vpn.netlifegy.com:51820"
            />
          </div>
          <div className="space-y-2 flex flex-col">
            <Label>Enable mining on full node</Label>
            <div className="flex items-center gap-3 pt-2">
              <Switch
                checked={enableMining}
                onCheckedChange={setEnableMining}
                data-testid="switch-mining"
              />
              <span className="text-sm text-muted-foreground">
                {enableMining ? 'Mining ON' : 'Mining OFF'}
              </span>
            </div>
          </div>
        </div>

        {/* Bootstrap peers field — shown when any non-genesis node is selected, or when genesis+others */}
        <div className="space-y-2 pt-1">
          <Label className="flex items-center gap-1.5">
            Bootstrap peers / genesis enode
            <span className="text-xs text-muted-foreground font-normal">(paste after genesis node is running)</span>
          </Label>
          <Input
            value={genesisBootstrap}
            onChange={e => setGenesisBootstrap(e.target.value)}
            placeholder="enode://abc123...@203.0.113.10:30300"
            className="font-mono text-xs"
          />
          <p className="text-xs text-muted-foreground">
            This enode address is injected as <code className="bg-black/30 px-1 rounded">GYDS_BOOTSTRAP_NODES</code> for fullnode/validator/bootnode, and as <code className="bg-black/30 px-1 rounded">BOOTSTRAP_PEERS</code> for genesis. Leave blank if the genesis node hasn't started yet — you can re-copy the command after.
          </p>
        </div>
      </GlassCard>

      {anySelected && (
        <>
          <GlassCard className="p-6 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="font-medium flex items-center gap-2">
                <Terminal className="h-4 w-4" />
                Bash install command
              </h4>
              <CopyBtn text={buildBashCommand()} label="Bash command" />
            </div>
            <pre className="text-xs bg-black/40 p-4 rounded overflow-x-auto whitespace-pre-wrap">
              {buildBashCommand()}
            </pre>
            <p className="text-xs text-muted-foreground border-t border-border/50 pt-2">
              Remote scripts are downloaded to a temporary folder, with local fallback. Run from the project checkout so each installer can build its bundled node source. Root access is requested only for node roles that need it.
            </p>
          </GlassCard>
          <GlassCard className="p-6 space-y-3 border-destructive/30">
            <div className="flex items-center justify-between">
              <h4 className="font-medium flex items-center gap-2">
                <Terminal className="h-4 w-4" />
                Uninstall selected nodes
              </h4>
              <CopyBtn text={buildUninstallCommand()} label="Uninstall command" />
            </div>
            <pre className="text-xs bg-black/40 p-4 rounded overflow-x-auto whitespace-pre-wrap">
              {buildUninstallCommand()}
            </pre>
            <p className="text-xs text-muted-foreground border-t border-border/50 pt-2">
              The command asks for confirmation, stops/removes selected node services and binaries, and keeps chain data, validator keys, wallets, configuration, and logs. Firewall rules, shared users, and dashboard registrations are left unchanged.
            </p>
          </GlassCard>
        </>
      )}

      {/* ── Register Node in DB ── */}
      {anySelected && (
        <GlassCard className="p-6 space-y-4 border-primary/30">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-primary/20">
              <PlusCircle className="h-5 w-5 text-primary" />
            </div>
            <div>
              <h4 className="font-semibold">Register Node Installation</h4>
              <p className="text-xs text-muted-foreground">
                Save this node to the dashboard so it appears in <strong>Approve Node Installations</strong>.
                Admin/Founder nodes are auto-approved.
              </p>
            </div>
          </div>

          {registered.length > 0 ? (
            <div className="flex items-start gap-3 p-3 rounded-lg bg-green-500/10 border border-green-500/20">
              <CheckCircle2 className="h-5 w-5 text-green-400 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-medium text-green-400">Registered successfully!</p>
                <p className="text-xs text-muted-foreground">{registered.join(', ')} — visible in Admin → Nodes tab.</p>
                <button
                  className="text-xs text-primary hover:underline mt-1"
                  onClick={() => setRegistered([])}
                >
                  Register another
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid md:grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-xs">Server IP or RPC URL</Label>
                  <Input
                    value={nodeIp}
                    onChange={e => setNodeIp(e.target.value)}
                    placeholder="203.0.113.10 or https://rpc.example.com"
                    className="h-9 text-sm"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Hostname (optional)</Label>
                  <Input
                    value={nodeHostname}
                    onChange={e => setNodeHostname(e.target.value)}
                    placeholder="e.g. node1.netlifegy.com"
                    className="h-9 text-sm"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">RPC port (optional)</Label>
                  <Input
                    value={nodeRpcPort}
                    onChange={e => setNodeRpcPort(e.target.value)}
                    placeholder={`Auto (${defaultRpcPortFor(selectedNodes[0]?.id ?? 'fullnode')})`}
                    inputMode="numeric"
                    className="h-9 text-sm font-mono"
                  />
                </div>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Use the server&apos;s own IP or <code className="bg-background/50 px-1 rounded">127.0.0.1</code> when the node runs on this host.
                For a remote node enter its public IP (or its full HTTPS RPC URL). <code>node-setup.sh</code> nodes use RPC port <code>8545</code>;
                bundled guardian-chain nodes use fullnode 8545, rpc/validator/boost 8547, genesis 8544, lite 8549.
                The dashboard probes the URL immediately; if unavailable, check <code>PUBLIC_RPC=yes</code> and the cloud firewall (8545/8546).
              </p>
              <div className="space-y-1.5">
                <Label className="text-xs">VPN IP (optional — only if you want WireGuard)</Label>
                <Input
                  value={nodeVpnIp}
                  onChange={e => setNodeVpnIp(e.target.value)}
                  placeholder="e.g. 10.0.0.4 — leave blank if you do not use WireGuard"
                  className="h-9 text-sm font-mono"
                />
                <p className="text-[11px] text-muted-foreground">
                  Stored exactly as entered. The dashboard never assigns, increments, or changes a VPN IP automatically.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">WireGuard Public Key (optional — fill in after key generation)</Label>
                <Input
                  value={nodeWgKey}
                  onChange={e => setNodeWgKey(e.target.value)}
                  placeholder="base64-encoded WireGuard public key"
                  className="h-9 text-sm font-mono"
                />
              </div>

              <div className="flex items-center justify-between pt-1">
                <div className="text-xs text-muted-foreground">
                  Will register: {selectedNodes.filter(n => n.id !== 'termux').map(n => n.label).join(', ')}
                </div>
                <Button
                  onClick={registerNodes}
                  disabled={registering}
                  className="gap-2"
                >
                  {registering
                    ? <><Loader2 className="h-4 w-4 animate-spin" /> Registering…</>
                    : <><PlusCircle className="h-4 w-4" /> Register Node{selectedNodes.length > 1 ? 's' : ''}</>
                  }
                </Button>
              </div>
            </div>
          )}
        </GlassCard>
      )}
    </div>
  );
}
