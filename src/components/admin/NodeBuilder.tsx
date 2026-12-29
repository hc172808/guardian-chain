import { useCallback, useEffect, useMemo, useState } from 'react';
import { GlassCard } from '@/components/ui/GlassCard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/contexts/AuthContext';
import { Hammer, Loader2, RefreshCw, Save, Server, AlertTriangle, CheckCircle2 } from 'lucide-react';

type Engine = 'explorer' | 'guardian';

interface BuildJob {
  id: string;
  status: string;
  engine: Engine;
  roles: string[];
  currentRole: string | null;
  steps: Array<{ role: string; command: string; status: string; exitCode: number | null }>;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  logs: string[];
  error: string | null;
}

interface BuilderStatus {
  running: boolean;
  currentJob: BuildJob | null;
  jobs: BuildJob[];
  capabilities: {
    root: boolean;
    sudoNonInteractive: boolean;
    explorerRoles: string[];
    guardianRoles: string[];
    oneNodePerServer: boolean;
    appDir: string;
  };
  settings: {
    mainNodeEnode: string;
    mainNodeIp: string;
    nodeEnodes: string;
    fullNodeEnodes: string;
    fullNodeIps: string;
    genesisFile: string;
    rpcUrls: Record<string, string>;
  };
}

const EXPLORER_LABELS: Record<string, string> = {
  main: 'MAIN (genesis)',
  full: 'Full node',
  lite: 'Lite node',
  rpc: 'RPC node',
  boost: 'Boost node',
  validator: 'Validator node',
};

const GUARDIAN_LABELS: Record<string, string> = {
  all: 'All local nodes (bootnode + full + lite)',
  fullnode: 'Full node',
  litenode: 'Lite node',
  validator: 'Validator node',
  rpc: 'RPC node',
  bootnode: 'Bootnode',
  genesis: 'Genesis node',
};

const RPC_ENV_FIELDS: Array<[string, string]> = [
  ['GYDS_GENESIS_RPC_URL', 'Genesis / MAIN RPC URL'],
  ['GYDS_MAIN_NODE_RPC_URL', 'MAIN node RPC URL'],
  ['GYDS_NODE_RPC_URLS', 'All node RPC URLs (comma/newline separated)'],
  ['GYDS_FULLNODE_RPC_URLS', 'Fullnode RPC URLs'],
  ['GYDS_LITENODE_RPC_URLS', 'Litenode RPC URLs'],
  ['GYDS_RPC_NODE_URLS', 'RPC node URLs'],
  ['GYDS_BOOSTNODE_RPC_URLS', 'Boostnode RPC URLs'],
  ['GYDS_VALIDATOR_RPC_URLS', 'Validator RPC URLs'],
];

export const NodeBuilder = () => {
  const { isAdmin, isFounder } = useAuth();
  const { toast } = useToast();
  const allowed = Boolean(isAdmin || isFounder);
  const [status, setStatus] = useState<BuilderStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [engine, setEngine] = useState<Engine>('explorer');
  const [roles, setRoles] = useState<string[]>([]);
  const [mainNodeEnode, setMainNodeEnode] = useState('');
  const [mainNodeIp, setMainNodeIp] = useState('');
  const [nodeEnodes, setNodeEnodes] = useState('');
  const [fullNodeEnodes, setFullNodeEnodes] = useState('');
  const [fullNodeIps, setFullNodeIps] = useState('');
  const [genesisFile, setGenesisFile] = useState('');
  const [publicRpc, setPublicRpc] = useState(false);
  const [nodeName, setNodeName] = useState('');
  const [adminWallet, setAdminWallet] = useState('');
  const [validatorAddress, setValidatorAddress] = useState('');
  const [rpcUrls, setRpcUrls] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [building, setBuilding] = useState(false);
  const [activeJob, setActiveJob] = useState<BuildJob | null>(null);

  const loadStatus = useCallback(async () => {
    if (!allowed) return;
    try {
      const res = await fetch('/api/admin/nodes/builder', { credentials: 'include', cache: 'no-store' });
      if (!res.ok) throw new Error('Could not load node builder status');
      const data: BuilderStatus = await res.json();
      setStatus(data);
      setRpcUrls((current) => ({ ...data.settings.rpcUrls, ...current }));
      setActiveJob((current) => {
        if (current && ['queued', 'running'].includes(current.status)) return current;
        return data.currentJob ?? data.jobs[0] ?? null;
      });
    } catch (error: any) {
      toast({ title: 'Node builder unavailable', description: error.message, variant: 'destructive' });
    } finally {
      setLoading(false);
    }
  }, [allowed, toast]);

  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    (async () => {
      const res = await fetch('/api/admin/nodes/builder', { credentials: 'include', cache: 'no-store' }).catch(() => null);
      if (!res || !res.ok || cancelled) { setLoading(false); return; }
      const data: BuilderStatus = await res.json();
      if (cancelled) return;
      setStatus(data);
      setMainNodeEnode(data.settings.mainNodeEnode);
      setMainNodeIp(data.settings.mainNodeIp);
      setNodeEnodes(data.settings.nodeEnodes);
      setFullNodeEnodes(data.settings.fullNodeEnodes);
      setFullNodeIps(data.settings.fullNodeIps);
      setGenesisFile(data.settings.genesisFile);
      setRpcUrls(data.settings.rpcUrls ?? {});
      setActiveJob(data.currentJob ?? data.jobs[0] ?? null);
      setLoading(false);
    })();
    const timer = window.setInterval(() => { void loadStatus(); }, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [allowed, loadStatus]);

  useEffect(() => {
    if (!activeJob || !['queued', 'running'].includes(activeJob.status)) return;
    const timer = window.setInterval(async () => {
      const res = await fetch(`/api/admin/nodes/build/${activeJob.id}`, { credentials: 'include', cache: 'no-store' }).catch(() => null);
      if (!res || !res.ok) return;
      const job: BuildJob = await res.json();
      setActiveJob(job);
      if (!['queued', 'running'].includes(job.status)) void loadStatus();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [activeJob, loadStatus]);

  const availableRoles = useMemo(() => engine === 'explorer'
    ? (status?.capabilities.explorerRoles ?? ['main', 'full', 'lite', 'rpc', 'boost', 'validator'])
    : (status?.capabilities.guardianRoles ?? ['all', 'fullnode', 'litenode', 'validator', 'rpc', 'bootnode', 'genesis']), [engine, status]);

  const toggleRole = (role: string) => {
    setRoles((current) => {
      if (engine === 'explorer') return current.includes(role) ? [] : [role];
      return current.includes(role) ? current.filter((entry) => entry !== role) : [...current, role];
    });
  };

  const saveEndpoints = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/admin/nodes/builder/settings', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          GYDS_MAIN_NODE_ENODE: mainNodeEnode.trim(),
          GYDS_MAIN_NODE_IP: mainNodeIp.trim(),
          GYDS_NODE_ENODES: nodeEnodes.trim(),
          GYDS_FULL_NODE_ENODES: fullNodeEnodes.trim(),
          GYDS_FULL_NODE_IPS: fullNodeIps.trim(),
          GYDS_GENESIS_FILE: genesisFile.trim(),
          ...Object.fromEntries(Object.entries(rpcUrls).map(([key, value]) => [key, value.trim()])),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not save node endpoints');
      toast({ title: 'Node endpoints saved', description: 'Saved to .env and applied to the running dashboard.' });
      void loadStatus();
    } catch (error: any) {
      toast({ title: 'Save failed', description: error.message, variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  };

  const startBuild = async (overrideRoles?: string[]) => {
    const selectedRoles = overrideRoles ?? roles;
    if (!selectedRoles.length) {
      toast({ title: 'Select a node role', variant: 'destructive' });
      return;
    }
    setBuilding(true);
    try {
      const res = await fetch('/api/admin/nodes/build', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engine,
          roles: selectedRoles,
          mainNodeIp: mainNodeIp.trim(),
          mainNodeEnode: mainNodeEnode.trim(),
          fullNodeIps: fullNodeIps.trim(),
          fullNodeEnodes: fullNodeEnodes.trim(),
          enodeUrls: nodeEnodes.trim(),
          genesisFile: genesisFile.trim(),
          publicRpc,
          nodeName: nodeName.trim(),
          adminWallet: adminWallet.trim(),
          validatorAddress: validatorAddress.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not start node build');
      setActiveJob(data.job ?? null);
      toast({ title: 'Node build started', description: `${engine} · ${selectedRoles.join(', ')}` });
    } catch (error: any) {
      toast({ title: 'Build failed to start', description: error.message, variant: 'destructive' });
    } finally {
      setBuilding(false);
    }
  };

  if (!allowed) return null;
  if (loading) {
    return <GlassCard className="p-4 text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading node builder...</GlassCard>;
  }

  const canRun = Boolean(status?.capabilities.root || status?.capabilities.sudoNonInteractive);
  const running = Boolean(activeJob && ['queued', 'running'].includes(activeJob.status));

  return (
    <GlassCard className="p-4 space-y-4 border-primary/20">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Hammer className="h-4 w-4 text-primary" />
          <span className="font-medium text-sm">Build Nodes from Dashboard</span>
          <Badge variant="outline" className="text-[10px]">Admin / Founder</Badge>
        </div>
        <Button variant="ghost" size="sm" onClick={loadStatus} disabled={running} className="h-7 gap-1 text-xs">
          <RefreshCw className="h-3.5 w-3.5" /> Refresh
        </Button>
      </div>

      <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
        <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p>gyds-explorer node-setup.sh installs <strong>one node per server</strong>. Save enode/RPC URLs below, then build one role at a time. The legacy guardian engine can build multiple local roles (including all) on this server.</p>
          {!canRun && <p>The dashboard process cannot run sudo non-interactively. Run the installer commands on the node server or grant passwordless sudo to the dashboard user.</p>}
          <p>Node working directory: <code>{status?.capabilities.appDir}</code></p>
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-2">
          <Label className="text-xs">Build engine</Label>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant={engine === 'explorer' ? 'default' : 'outline'} onClick={() => { setEngine('explorer'); setRoles([]); }}>gyds-explorer node-setup.sh</Button>
            <Button type="button" size="sm" variant={engine === 'guardian' ? 'default' : 'outline'} onClick={() => { setEngine('guardian'); setRoles([]); }}>Bundled guardian installers</Button>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {engine === 'explorer'
              ? 'Uses github.com/hc172808/gyds-explorer node-setup.sh (recommended). Roles: main/full/lite/rpc/boost/validator; one node per click.'
              : 'Uses this repository public/scripts/install-*.sh. Supports building individual legacy roles or all local nodes on this server.'}
          </p>
        </div>
        <div className="space-y-2">
          <Label className="text-xs">Select {engine === 'explorer' ? 'node role' : 'node role(s)'}</Label>
          <div className="flex flex-wrap gap-1.5">
            {availableRoles.map((role) => {
              const selected = roles.includes(role);
              return (
                <button
                  key={role}
                  type="button"
                  onClick={() => toggleRole(role)}
                  className={`px-2.5 py-1.5 rounded-md border text-xs transition-colors ${selected ? 'border-primary bg-primary/15 text-primary' : 'border-border/50 text-muted-foreground hover:border-primary/40'}`}
                >
                  {engine === 'explorer' ? EXPLORER_LABELS[role] ?? role : GUARDIAN_LABELS[role] ?? role}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button
              size="sm"
              className="gap-1.5"
              disabled={building || running || !roles.length || !canRun}
              onClick={() => startBuild()}
            >
              {building || running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Hammer className="h-3.5 w-3.5" />}
              {running ? 'Building…' : `Build ${roles.length > 1 ? 'selected nodes' : 'node'}`}
            </Button>
            {engine === 'explorer' && roles.length === 1 && availableRoles.filter((role) => role !== roles[0]).slice(0, 3).map((role) => (
              <Button
                key={role}
                size="sm"
                variant="outline"
                disabled={building || running || !canRun}
                onClick={() => { setRoles([role]); void startBuild([role]); }}
              >
                Build {EXPLORER_LABELS[role] ?? role}
              </Button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <Label className="text-xs">MAIN node enode URL</Label>
          <Input value={mainNodeEnode} onChange={(e) => setMainNodeEnode(e.target.value)} placeholder="enode://<128 hex>@MAIN_IP:30303" className="font-mono text-xs h-9" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">MAIN node IP / host (optional if enode is set)</Label>
          <Input value={mainNodeIp} onChange={(e) => setMainNodeIp(e.target.value)} placeholder="e.g. 203.0.113.10" className="font-mono text-xs h-9" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">FULL node enode URLs (comma-separated for lite nodes)</Label>
          <Input value={fullNodeEnodes} onChange={(e) => setFullNodeEnodes(e.target.value)} placeholder="enode://...@FULL_IP:30303,enode://...@FULL2_IP:30303" className="font-mono text-xs h-9" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">FULL node IPs (optional if full enodes are set)</Label>
          <Input value={fullNodeIps} onChange={(e) => setFullNodeIps(e.target.value)} placeholder="203.0.113.11,203.0.113.12" className="font-mono text-xs h-9" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">All node enode URLs (saved to GYDS_NODE_ENODES)</Label>
          <Input value={nodeEnodes} onChange={(e) => setNodeEnodes(e.target.value)} placeholder="enode://...,enode://..." className="font-mono text-xs h-9" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">genesis.json path on this server (non-MAIN nodes)</Label>
          <Input value={genesisFile} onChange={(e) => setGenesisFile(e.target.value)} placeholder="/etc/gyds/genesis.json or /tmp/genesis.json" className="font-mono text-xs h-9" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">Node name (optional)</Label>
          <Input value={nodeName} onChange={(e) => setNodeName(e.target.value)} placeholder="e.g. gyds-full-01" className="font-mono text-xs h-9" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">MAIN admin wallet (optional)</Label>
          <Input value={adminWallet} onChange={(e) => setAdminWallet(e.target.value)} placeholder="0x... (blank creates a new one)" className="font-mono text-xs h-9" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">Validator address (optional)</Label>
          <Input value={validatorAddress} onChange={(e) => setValidatorAddress(e.target.value)} placeholder="0x... (validator role only)" className="font-mono text-xs h-9" />
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground self-end pb-2">
          <input type="checkbox" checked={publicRpc} onChange={(e) => setPublicRpc(e.target.checked)} />
          Expose RPC publicly for remote dashboard monitoring (PUBLIC_RPC=yes)
        </label>
      </div>

      <div className="space-y-2 border-t border-border/30 pt-3">
        <div className="flex items-center justify-between">
          <Label className="text-xs">Node &amp; RPC URLs saved to .env (used by Genesis Time and node monitoring)</Label>
          <Button size="sm" variant="outline" onClick={saveEndpoints} disabled={saving} className="gap-1.5 h-8 text-xs">
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            Save endpoints
          </Button>
        </div>
        <div className="grid gap-2 md:grid-cols-2">
          {RPC_ENV_FIELDS.map(([key, label]) => (
            <div key={key} className="space-y-1">
              <Label className="text-[11px] text-muted-foreground">{label} <code className="ml-1">{key}</code></Label>
              <Input
                value={rpcUrls[key] ?? ''}
                onChange={(e) => setRpcUrls((current) => ({ ...current, [key]: e.target.value }))}
                placeholder="http://SERVER_IP:8545 or https://rpc.yourdomain.com"
                className="font-mono text-xs h-8"
              />
            </div>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground">
          Genesis Time reads these RPC URLs from .env (and node registrations). The RPC must be reachable by the dashboard and return block zero via eth_getBlockByNumber(&quot;0x0&quot;).
        </p>
      </div>

      {activeJob && (
        <div className="space-y-2 border-t border-border/30 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm">
              {activeJob.status === 'succeeded' ? <CheckCircle2 className="h-4 w-4 text-emerald-400" /> : activeJob.status === 'failed' ? <AlertTriangle className="h-4 w-4 text-destructive" /> : <Loader2 className="h-4 w-4 animate-spin text-primary" />}
              <span className="font-medium capitalize">{activeJob.status}</span>
              <span className="text-xs text-muted-foreground">{activeJob.engine} · {activeJob.roles.join(', ')}</span>
              {activeJob.currentRole && running && <span className="text-xs text-primary">current: {activeJob.currentRole}</span>}
            </div>
            {activeJob.error && <span className="text-xs text-destructive">{activeJob.error}</span>}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {activeJob.steps.map((step) => (
              <Badge key={step.role} variant="outline" className={`text-[10px] ${step.status === 'succeeded' ? 'text-emerald-400 border-emerald-400/40' : step.status === 'failed' ? 'text-destructive border-destructive/40' : step.status === 'running' ? 'text-primary border-primary/40' : ''}`}>
                {step.role}: {step.status}
              </Badge>
            ))}
          </div>
          <pre className="max-h-64 overflow-auto rounded-lg bg-black/40 p-3 text-[11px] font-mono text-muted-foreground whitespace-pre-wrap">
            {activeJob.logs.length ? activeJob.logs.join('\n') : 'Waiting for build output...'}
          </pre>
        </div>
      )}
    </GlassCard>
  );
};
