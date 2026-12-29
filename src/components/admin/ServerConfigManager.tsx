import { useState, useEffect } from 'react';
import { GlassCard } from '@/components/ui/GlassCard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/hooks/use-toast';
import {
  Eye, EyeOff, Save, RefreshCw, CheckCircle2, AlertCircle, Copy,
  Wallet, KeyRound, MessageCircle, Mail, Globe, Zap, ChevronDown, ChevronRight, Radio
} from 'lucide-react';
import { Wallet as EthersWallet } from 'ethers';

interface EndpointHealth {
  url: string;
  ok: boolean;
  chainId?: number;
  blockNumber?: number;
  latencyMs?: number;
  error?: string;
}

const MASKED = '••••••••';

interface ConfigValues {
  ADMIN_WALLET: string;
  FOUNDER_WALLET: string;
  REWARD_ADDRESS: string;
  GYDS_TREASURY_FOUNDER_ADDRESS: string;
  GYDS_TREASURY_MINING_POOL_ADDRESS: string;
  GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS: string;
  GYDS_TREASURY_STAKING_REWARDS_ADDRESS: string;
  GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS: string;
  GYDS_TREASURY_TEAM_ADDRESS: string;
  GITHUB_TOKEN: string;
  VITE_HCAPTCHA_SITE_KEY: string;
  HCAPTCHA_SECRET_KEY: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_CHAT_ID: string;
  SMTP_HOST: string;
  SMTP_PORT: string;
  SMTP_USER: string;
  SMTP_PASS: string;
  SMTP_FROM: string;
  WHATSAPP_TOKEN: string;
  WHATSAPP_PHONE_ID: string;
  GYDS_BOOTSTRAP_NODES: string;
  GYDS_NODE_SCRIPTS_URL: string;
  GYDS_RPC_URL: string;
  GYDS_RPC_BACKUP_URLS: string;
  GYDS_LOCAL_RPC_URL: string;
  GYDS_MAIN_NODE_ENODE: string;
  GYDS_MAIN_NODE_IP: string;
  GYDS_NODE_ENODES: string;
  GYDS_FULL_NODE_ENODES: string;
  GYDS_FULL_NODE_IPS: string;
  GYDS_GENESIS_FILE: string;
  GYDS_GENESIS_RPC_URL: string;
  GYDS_MAIN_NODE_RPC_URL: string;
  GYDS_NODE_RPC_URLS: string;
  GYDS_FULLNODE_RPC_URLS: string;
  GYDS_LITENODE_RPC_URLS: string;
  GYDS_RPC_NODE_URLS: string;
  GYDS_BOOSTNODE_RPC_URLS: string;
  GYDS_VALIDATOR_RPC_URLS: string;
  BRIDGE_RELAYER_SECRET: string;
  GYDS_DEFI_CUSTODY_ADDRESS: string;
  GYDS_VAULT_CONTRACTS: string;
  ENABLE_SERVER_UPDATES: string;
  DASHBOARD_UPDATE_STATE_DIR: string;
  DASHBOARD_APP_DIR: string;
  GYDS_SWAP_WGYDS_ADDRESS: string;
  GYDS_SWAP_FACTORY_ADDRESS: string;
  GYDS_SWAP_ROUTER_ADDRESS: string;
  GYDS_SWAP_FARM_ADDRESS: string;
  GYDS_USDT_TOKEN_ADDRESS: string;
  GYDS_GYD_TOKEN_ADDRESS: string;
  TREASURY_PRIVATE_KEY: string;
  DISCORD_WEBHOOK_URL: string;
}

const GENESIS_RECIPIENTS = [
  ['GYDS_TREASURY_FOUNDER_ADDRESS', 'Founder genesis recipient'],
  ['GYDS_TREASURY_MINING_POOL_ADDRESS', 'Mining pool recipient'],
  ['GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS', 'Liquidity pool recipient'],
  ['GYDS_TREASURY_STAKING_REWARDS_ADDRESS', 'Staking rewards recipient'],
  ['GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS', 'Development fund recipient'],
  ['GYDS_TREASURY_TEAM_ADDRESS', 'Team recipient'],
] as const;
type GenesisRecipientKey = typeof GENESIS_RECIPIENTS[number][0];

const EMPTY: ConfigValues = {
  ADMIN_WALLET: '', FOUNDER_WALLET: '', REWARD_ADDRESS: '',
  GYDS_TREASURY_FOUNDER_ADDRESS: '',
  GYDS_TREASURY_MINING_POOL_ADDRESS: '',
  GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS: '',
  GYDS_TREASURY_STAKING_REWARDS_ADDRESS: '',
  GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS: '',
  GYDS_TREASURY_TEAM_ADDRESS: '',
  GITHUB_TOKEN: '', VITE_HCAPTCHA_SITE_KEY: '', HCAPTCHA_SECRET_KEY: '',
  TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '',
  SMTP_HOST: '', SMTP_PORT: '587', SMTP_USER: '', SMTP_PASS: '', SMTP_FROM: '',
  WHATSAPP_TOKEN: '', WHATSAPP_PHONE_ID: '',
  GYDS_BOOTSTRAP_NODES: '',
  GYDS_NODE_SCRIPTS_URL: '',
  GYDS_RPC_URL: '', GYDS_RPC_BACKUP_URLS: '', GYDS_LOCAL_RPC_URL: '',
  GYDS_MAIN_NODE_ENODE: '', GYDS_MAIN_NODE_IP: '', GYDS_NODE_ENODES: '',
  GYDS_FULL_NODE_ENODES: '', GYDS_FULL_NODE_IPS: '', GYDS_GENESIS_FILE: '',
  GYDS_GENESIS_RPC_URL: '', GYDS_MAIN_NODE_RPC_URL: '', GYDS_NODE_RPC_URLS: '',
  GYDS_FULLNODE_RPC_URLS: '', GYDS_LITENODE_RPC_URLS: '', GYDS_RPC_NODE_URLS: '',
  GYDS_BOOSTNODE_RPC_URLS: '', GYDS_VALIDATOR_RPC_URLS: '',
  BRIDGE_RELAYER_SECRET: '', GYDS_DEFI_CUSTODY_ADDRESS: '', GYDS_VAULT_CONTRACTS: '',
  ENABLE_SERVER_UPDATES: 'true', DASHBOARD_UPDATE_STATE_DIR: '/var/lib/gydschain-updates', DASHBOARD_APP_DIR: '/var/www/gydschain',
  GYDS_SWAP_WGYDS_ADDRESS: '', GYDS_SWAP_FACTORY_ADDRESS: '',
  GYDS_SWAP_ROUTER_ADDRESS: '', GYDS_SWAP_FARM_ADDRESS: '',
  GYDS_USDT_TOKEN_ADDRESS: '', GYDS_GYD_TOKEN_ADDRESS: '',
  TREASURY_PRIVATE_KEY: '',
  DISCORD_WEBHOOK_URL: '',
};

interface TreasuryStatus {
  configured: boolean;
  address: string | null;
  balance: string | null;
  balanceError?: string;
}

const SECRET_KEYS: (keyof ConfigValues)[] = [
  'GITHUB_TOKEN', 'HCAPTCHA_SECRET_KEY', 'TELEGRAM_BOT_TOKEN', 'SMTP_PASS', 'WHATSAPP_TOKEN', 'BRIDGE_RELAYER_SECRET',
];

function SecretInput({
  id, value, onChange, placeholder,
}: { id: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  const [show, setShow] = useState(false);
  const masked = value === MASKED;
  return (
    <div className="relative">
      <Input
        id={id}
        type={show ? 'text' : 'password'}
        value={value}
        placeholder={placeholder ?? 'Enter value (leave blank to keep current)'}
        onChange={e => onChange(e.target.value)}
        className="pr-10 bg-black/20 border-border/40 font-mono text-sm"
      />
      <button
        type="button"
        onClick={() => setShow(s => !s)}
        className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
      >
        {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </button>
      {masked && (
        <p className="text-xs text-amber-400 mt-1">Currently set — leave as-is to keep, or type a new value to replace.</p>
      )}
    </div>
  );
}

function Section({
  icon: Icon, title, desc, children, defaultOpen = true,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  desc: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <GlassCard className="overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center gap-3 p-4 hover:bg-white/5 transition-colors text-left"
      >
        <div className="p-2 rounded-lg bg-primary/20 shrink-0">
          <Icon className="h-4 w-4 text-primary" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-sm">{title}</p>
          <p className="text-xs text-muted-foreground">{desc}</p>
        </div>
        {open ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
      </button>
      {open && <div className="p-4 pt-0 space-y-4 border-t border-border/20">{children}</div>}
    </GlassCard>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs font-medium text-muted-foreground uppercase tracking-wide">{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function ServerConfigManager() {
  const { toast } = useToast();
  const [values, setValues] = useState<ConfigValues>(EMPTY);
  const [keysSet, setKeysSet] = useState<Partial<Record<keyof ConfigValues, boolean>>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [restartStatus, setRestartStatus] = useState<null | 'pending' | 'ok' | 'no-pm2'>(null);
  const [health, setHealth] = useState<EndpointHealth[] | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthCheckedAt, setHealthCheckedAt] = useState<string | null>(null);
  const [treasury, setTreasury] = useState<TreasuryStatus | null>(null);
  const [treasuryLoading, setTreasuryLoading] = useState(false);
  const [generated, setGenerated] = useState<{ address: string; privateKey: string } | null>(null);
  const [generating, setGenerating] = useState(false);
  const [generatedRecipients, setGeneratedRecipients] = useState<Partial<Record<GenesisRecipientKey, { address: string; privateKey: string }>>>({});
  const [revealedRecipientKeys, setRevealedRecipientKeys] = useState<Partial<Record<GenesisRecipientKey, boolean>>>({});
  const [recipientBackupsConfirmed, setRecipientBackupsConfirmed] = useState<Partial<Record<GenesisRecipientKey, boolean>>>({});
  const [generatingRecipient, setGeneratingRecipient] = useState<GenesisRecipientKey | null>(null);

  const set = (k: keyof ConfigValues) => (v: string) =>
    setValues(prev => ({ ...prev, [k]: v }));

  const loadTreasury = async () => {
    setTreasuryLoading(true);
    try {
      const res = await fetch('/api/admin/treasury/status', { credentials: 'include' });
      const data = await res.json();
      setTreasury(data);
    } catch {
      toast({ title: 'Failed to load treasury status', variant: 'destructive' });
    } finally {
      setTreasuryLoading(false);
    }
  };

  useEffect(() => { loadTreasury(); }, []);

  const generateWallet = async () => {
    setGenerating(true);
    try {
      const res = await fetch('/api/admin/treasury/generate', { method: 'POST', credentials: 'include' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Failed to generate');
      setGenerated({ address: data.address, privateKey: data.privateKey });
    } catch (e: any) {
      toast({ title: 'Failed to generate wallet', description: e.message, variant: 'destructive' });
    } finally {
      setGenerating(false);
    }
  };

  const generateGenesisRecipient = (key: GenesisRecipientKey) => {
    const existingAddress = values[key]?.trim();
    if (existingAddress && !window.confirm(
      `Generate a new wallet for this mainnet recipient? This replaces the address in the unsaved field. It will not move funds from the old address or change an already initialized chain. Back up any existing generated key before continuing.`,
    )) return;

    setGeneratingRecipient(key);
    try {
      const wallet = EthersWallet.createRandom();
      set(key)(wallet.address);
      setGeneratedRecipients((current) => ({
        ...current,
        [key]: { address: wallet.address, privateKey: wallet.privateKey },
      }));
      setRevealedRecipientKeys((current) => ({ ...current, [key]: false }));
      setRecipientBackupsConfirmed((current) => ({ ...current, [key]: false }));
      toast({
        title: 'Mainnet recipient wallet generated',
        description: 'Back up the private key before saving the address. The key is not sent to the server.',
      });
    } catch (error: any) {
      toast({
        title: 'Failed to generate wallet',
        description: error?.message ?? 'Secure browser randomness is unavailable.',
        variant: 'destructive',
      });
    } finally {
      setGeneratingRecipient(null);
    }
  };

  const updateGenesisRecipientAddress = (key: GenesisRecipientKey, address: string) => {
    const generatedWallet = generatedRecipients[key];
    if (generatedWallet && address.trim().toLowerCase() !== generatedWallet.address.toLowerCase()) {
      if (!window.confirm('Changing this address will discard its generated private key from this page. Back it up first. Continue?')) return;
      setGeneratedRecipients((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      setRevealedRecipientKeys((current) => ({ ...current, [key]: false }));
      setRecipientBackupsConfirmed((current) => ({ ...current, [key]: false }));
    }
    set(key)(address);
  };

  const copyGenesisRecipientKey = async (key: GenesisRecipientKey) => {
    const privateKey = generatedRecipients[key]?.privateKey;
    if (!privateKey) return;
    try {
      await navigator.clipboard.writeText(privateKey);
      toast({ title: 'Private key copied', description: 'Store it securely outside this app.' });
    } catch {
      toast({ title: 'Could not copy private key', description: 'Reveal it and copy it manually.', variant: 'destructive' });
    }
  };

  const useGeneratedKey = () => {
    if (!generated) return;
    set('TREASURY_PRIVATE_KEY')(generated.privateKey);
    toast({ title: 'Private key loaded into the field below', description: 'Click "Save & Apply" to store it, then fund this address on-chain.' });
  };

  const checkHealth = async () => {
    setHealthLoading(true);
    try {
      const res = await fetch('/api/network-config/health', { credentials: 'include' });
      const data = await res.json();
      setHealth(data.results ?? []);
      setHealthCheckedAt(data.checkedAt ?? null);
    } catch {
      toast({ title: 'Failed to check RPC health', variant: 'destructive' });
    } finally {
      setHealthLoading(false);
    }
  };

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/server-config', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to load');
      const data = await res.json();
      setValues({ ...EMPTY, ...data.values });
      setKeysSet(data.keysSet ?? {});
    } catch {
      toast({ title: 'Failed to load config', variant: 'destructive' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const save = async () => {
    const missingBackups = GENESIS_RECIPIENTS.filter(([key]) => {
      const generatedWallet = generatedRecipients[key];
      return generatedWallet
        && values[key].trim().toLowerCase() === generatedWallet.address.toLowerCase()
        && recipientBackupsConfirmed[key] !== true;
    });
    if (missingBackups.length > 0) {
      toast({
        title: 'Back up generated keys before saving',
        description: `Confirm that you saved the private key for: ${missingBackups.map(([, label]) => label).join(', ')}.`,
        variant: 'destructive',
      });
      return;
    }
    setSaving(true);
    setRestartStatus(null);
    try {
      const payload: Record<string, string> = {};
      for (const [k, v] of Object.entries(values) as [keyof ConfigValues, string][]) {
        if (v && v !== MASKED) payload[k] = v;
      }
      const res = await fetch('/api/admin/server-config', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Save failed');
      setRestartStatus(data.restarted ? 'ok' : 'no-pm2');
      toast({ title: 'Configuration saved', description: data.restarted ? 'Service restarted via PM2.' : 'Changes applied. Manual restart may be needed for some vars.' });
      await load();
      await loadTreasury();
    } catch (e: any) {
      toast({ title: 'Save failed', description: e.message, variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <GlassCard className="p-8 text-center">
        <RefreshCw className="h-6 w-6 animate-spin mx-auto mb-2 text-primary" />
        <p className="text-sm text-muted-foreground">Loading configuration…</p>
      </GlassCard>
    );
  }

  return (
    <div className="space-y-4">
      <GlassCard className="p-5">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div>
            <h2 className="text-lg font-bold flex items-center gap-2">
              <Zap className="h-5 w-5 text-primary" /> Server Configuration
            </h2>
            <p className="text-sm text-muted-foreground mt-0.5">
              Changes are saved to <code className="bg-black/30 px-1 rounded text-xs">.env</code>; applicable node settings are also synced to
              {' '}<code className="bg-black/30 px-1 rounded text-xs">gyds-config.env</code>. The service restarts when PM2 is available.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              <RefreshCw className="h-4 w-4 mr-1.5" /> Reload
            </Button>
            <Button size="sm" onClick={save} disabled={saving} className="gap-2 bg-primary hover:bg-primary/90">
              <Save className="h-4 w-4" />
              {saving ? 'Saving…' : 'Save & Apply'}
            </Button>
          </div>
        </div>

        {restartStatus && (
          <div className={`mt-4 flex items-center gap-2 p-3 rounded-lg text-sm ${
            restartStatus === 'ok'
              ? 'bg-green-500/10 text-green-400 border border-green-500/20'
              : 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
          }`}>
            {restartStatus === 'ok'
              ? <><CheckCircle2 className="h-4 w-4 shrink-0" /> Saved and service restarted via PM2. Changes are live.</>
              : <><AlertCircle className="h-4 w-4 shrink-0" /> Saved to disk. PM2 not detected — run <code className="bg-black/20 px-1 rounded">pm2 restart gydschain-api</code> to apply.</>
            }
          </div>
        )}
      </GlassCard>

      <Section icon={Wallet} title="Wallets" desc="Admin, founder, and mining wallet addresses">
        <Field label="Admin Wallet" hint="Used for admin-level on-chain actions">
          <Input
            value={values.ADMIN_WALLET}
            onChange={e => set('ADMIN_WALLET')(e.target.value)}
            placeholder="0x..."
            className="bg-black/20 border-border/40 font-mono text-sm"
          />
        </Field>
        <Field label="Founder Wallet" hint="Founder identity wallet address">
          <Input
            value={values.FOUNDER_WALLET}
            onChange={e => set('FOUNDER_WALLET')(e.target.value)}
            placeholder="0x..."
            className="bg-black/20 border-border/40 font-mono text-sm"
          />
        </Field>
        <Field label="Mining / Reward Wallet" hint="Receives mining rewards and validator payouts (also exported as GYDS_MINING_WALLET)">
          <Input
            value={values.REWARD_ADDRESS}
            onChange={e => set('REWARD_ADDRESS')(e.target.value)}
            placeholder="0x..."
            className="bg-black/20 border-border/40 font-mono text-sm"
          />
        </Field>
      </Section>

      <Section icon={Wallet} title="Mainnet Genesis Treasury Recipients" desc="Six public addresses for mainnet's fixed genesis allocation" defaultOpen={false}>
        <p className="text-xs text-muted-foreground md:col-span-2">
          Mainnet only. These are separate from Admin and Founder identity addresses above, and are not used for testnet pre-mints. Each address must be valid and unique. Generated private keys stay in this page and are never sent to server config.
        </p>
        <p className="text-xs text-muted-foreground md:col-span-2">
          These addresses receive large fixed genesis allocations. Prefer an address controlled by a hardware or offline wallet when possible; if you generate one here, back up its key offline before saving.
        </p>
        {GENESIS_RECIPIENTS.map(([key, label]) => {
          const generatedWallet = generatedRecipients[key];
          const isGeneratedAddress = generatedWallet
            && values[key].trim().toLowerCase() === generatedWallet.address.toLowerCase();
          return (
            <Field key={key} label={label} hint={`${key} · mainnet only`}>
              <div className="flex gap-2">
                <Input
                  value={values[key]}
                  onChange={e => updateGenesisRecipientAddress(key, e.target.value)}
                  placeholder="0x..."
                  className="min-w-0 flex-1 bg-black/20 border-border/40 font-mono text-sm"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 gap-1.5"
                  onClick={() => generateGenesisRecipient(key)}
                  disabled={generatingRecipient !== null}
                >
                  <Wallet className="h-3.5 w-3.5" />
                  {generatingRecipient === key ? 'Generating…' : 'Generate'}
                </Button>
              </div>
              {isGeneratedAddress && generatedWallet && (
                <div className="mt-2 space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
                  <p className="text-xs text-amber-300">
                    This key exists only in this browser page. Save it outside the app before leaving; only the public address is sent when you click Save &amp; Apply.
                  </p>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <code className="min-w-0 flex-1 break-all rounded bg-black/20 px-2 py-1 text-xs font-mono">
                      {revealedRecipientKeys[key] ? generatedWallet.privateKey : '••••••••••••••••••••••••••••••••'}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setRevealedRecipientKeys((current) => ({ ...current, [key]: !current[key] }))}
                    >
                      {revealedRecipientKeys[key] ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                      {revealedRecipientKeys[key] ? 'Hide' : 'Reveal'}
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => copyGenesisRecipientKey(key)}>
                      <Copy className="h-3.5 w-3.5" />
                      Copy
                    </Button>
                  </div>
                  <label className="flex items-start gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      className="mt-0.5 accent-primary"
                      checked={recipientBackupsConfirmed[key] === true}
                      onChange={(event) => setRecipientBackupsConfirmed((current) => ({
                        ...current,
                        [key]: event.target.checked,
                      }))}
                    />
                    I saved this private key somewhere secure outside the app.
                  </label>
                </div>
              )}
            </Field>
          );
        })}
      </Section>

      <Section icon={KeyRound} title="Auth & Captcha" desc="GitHub token and hCaptcha keys" defaultOpen={false}>
        <Field label="GitHub Personal Access Token" hint="Used by node install scripts to pull from private repos">
          <SecretInput
            id="GITHUB_TOKEN"
            value={values.GITHUB_TOKEN || (keysSet.GITHUB_TOKEN ? MASKED : '')}
            onChange={set('GITHUB_TOKEN')}
          />
        </Field>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="hCaptcha Site Key" hint="Public key sent to the browser (faucet protection)">
            <Input
              value={values.VITE_HCAPTCHA_SITE_KEY}
              onChange={e => set('VITE_HCAPTCHA_SITE_KEY')(e.target.value)}
              placeholder="10000000-ffff-ffff-ffff-000000000001"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
          <Field label="hCaptcha Secret Key" hint="Server-side verification key (never sent to client)">
            <SecretInput
              id="HCAPTCHA_SECRET_KEY"
              value={values.HCAPTCHA_SECRET_KEY || (keysSet.HCAPTCHA_SECRET_KEY ? MASKED : '')}
              onChange={set('HCAPTCHA_SECRET_KEY')}
            />
          </Field>
        </div>
      </Section>

      <Section icon={MessageCircle} title="Discord Alerts" desc="Post monitoring alerts and governance events to a Discord channel" defaultOpen={false}>
        <Field label="Discord Webhook URL" hint="Create a webhook in your Discord server Settings → Integrations → Webhooks. Paste the full URL here.">
          <Input
            value={values.DISCORD_WEBHOOK_URL}
            onChange={e => set('DISCORD_WEBHOOK_URL')(e.target.value)}
            placeholder="https://discord.com/api/webhooks/..."
            className="bg-black/20 border-border/40 font-mono text-sm"
          />
        </Field>
        <p className="text-xs text-muted-foreground">
          When set, the app automatically posts alerts for: node down/up events, large bridge transfers, new governance proposals, and monitoring threshold breaches (all validators inactive, RPC unreachable, DB failure).
        </p>
      </Section>

      <Section icon={MessageCircle} title="Telegram Alerts" desc="Send admin alerts to a Telegram chat" defaultOpen={false}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="Bot Token" hint="From @BotFather">
            <SecretInput
              id="TELEGRAM_BOT_TOKEN"
              value={values.TELEGRAM_BOT_TOKEN || (keysSet.TELEGRAM_BOT_TOKEN ? MASKED : '')}
              onChange={set('TELEGRAM_BOT_TOKEN')}
            />
          </Field>
          <Field label="Chat ID" hint="Numeric chat/group ID">
            <Input
              value={values.TELEGRAM_CHAT_ID}
              onChange={e => set('TELEGRAM_CHAT_ID')(e.target.value)}
              placeholder="-1001234567890"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
        </div>
      </Section>

      <Section icon={Mail} title="Email / SMTP" desc="Transactional email for verification, password reset, notifications" defaultOpen={false}>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Field label="SMTP Host">
            <Input
              value={values.SMTP_HOST}
              onChange={e => set('SMTP_HOST')(e.target.value)}
              placeholder="smtp.gmail.com"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
          <Field label="SMTP Port">
            <Input
              value={values.SMTP_PORT}
              onChange={e => set('SMTP_PORT')(e.target.value)}
              placeholder="587"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
          <Field label="From Address">
            <Input
              value={values.SMTP_FROM}
              onChange={e => set('SMTP_FROM')(e.target.value)}
              placeholder="no-reply@netlifegy.com"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="SMTP Username">
            <Input
              value={values.SMTP_USER}
              onChange={e => set('SMTP_USER')(e.target.value)}
              placeholder="you@gmail.com"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
          <Field label="SMTP Password">
            <SecretInput
              id="SMTP_PASS"
              value={values.SMTP_PASS || (keysSet.SMTP_PASS ? MASKED : '')}
              onChange={set('SMTP_PASS')}
              placeholder="App password or SMTP password"
            />
          </Field>
        </div>
      </Section>

      <Section icon={MessageCircle} title="WhatsApp (Meta Business API)" desc="Send OTP codes and alerts via WhatsApp" defaultOpen={false}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="API Token" hint="Meta Cloud API permanent token">
            <SecretInput
              id="WHATSAPP_TOKEN"
              value={values.WHATSAPP_TOKEN || (keysSet.WHATSAPP_TOKEN ? MASKED : '')}
              onChange={set('WHATSAPP_TOKEN')}
            />
          </Field>
          <Field label="Phone Number ID" hint="From your Meta Business phone number">
            <Input
              value={values.WHATSAPP_PHONE_ID}
              onChange={e => set('WHATSAPP_PHONE_ID')(e.target.value)}
              placeholder="123456789012345"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
        </div>
      </Section>

      <Section icon={Globe} title="Network" desc="RPC endpoints, bootstrap nodes, and live reachability" defaultOpen={true}>
        <Field label="Bootstrap Node(s)" hint="Comma-separated enode:// URIs. Written as GYDS_BOOTSTRAP_NODES in gyds-config.env for all node install scripts.">
          <Input
            value={values.GYDS_BOOTSTRAP_NODES}
            onChange={e => set('GYDS_BOOTSTRAP_NODES')(e.target.value)}
            placeholder="enode://abc123...@bootnode1.netlifegy.com:30303,enode://def456...@bootnode2.netlifegy.com:30303"
            className="bg-black/20 border-border/40 font-mono text-sm"
          />
        </Field>
        <Field
          label="Node scripts repository / URL (optional)"
          hint="Leave blank to use the bundled guardian-chain scripts. Set a GitHub owner/repo such as hc172808/gyds-explorer, a GitHub repo URL, or a raw scripts base URL. The dashboard Node Installer copies commands using this source and falls back to bundled scripts."
        >
          <Input
            value={values.GYDS_NODE_SCRIPTS_URL}
            onChange={e => set('GYDS_NODE_SCRIPTS_URL')(e.target.value)}
            placeholder="hc172808/gyds-explorer"
            className="bg-black/20 border-border/40 font-mono text-sm"
          />
        </Field>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="Primary RPC URL" hint="What wallets & this app hit first. Overrides the built-in https://rpc.netlifegy.com default.">
            <Input
              value={values.GYDS_RPC_URL}
              onChange={e => set('GYDS_RPC_URL')(e.target.value)}
              placeholder="https://rpc.netlifegy.com or your own node's public URL"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
          <Field label="Backup RPC URL(s)" hint="Comma-separated. Tried in order if the primary fails.">
            <Input
              value={values.GYDS_RPC_BACKUP_URLS}
              onChange={e => set('GYDS_RPC_BACKUP_URLS')(e.target.value)}
              placeholder="https://rpc2.netlifegy.com,https://rpc3.netlifegy.com"
              className="bg-black/20 border-border/40 font-mono text-sm"
            />
          </Field>
        </div>
        <Field label="Local Node RPC URL" hint="Point this at your own running node (e.g. an RPC/full node you started on your server) — takes priority over localhost defaults.">
          <Input
            value={values.GYDS_LOCAL_RPC_URL}
            onChange={e => set('GYDS_LOCAL_RPC_URL')(e.target.value)}
            placeholder="http://your-server-ip:8545"
            className="bg-black/20 border-border/40 font-mono text-sm"
          />
        </Field>

        <div className="pt-2 border-t border-border/20 space-y-4">
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Node enode &amp; RPC URLs (used by Genesis Time and node builder)</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="MAIN node enode URL" hint="P2P enode://... URL of the MAIN/genesis node. Used when building full/lite/rpc/boost/validator nodes.">
              <Input value={values.GYDS_MAIN_NODE_ENODE} onChange={e => set('GYDS_MAIN_NODE_ENODE')(e.target.value)} placeholder="enode://<128 hex>@MAIN_IP:30303" className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="MAIN node IP / host" hint="IP or hostname of the MAIN node; can be derived from the MAIN enode URL.">
              <Input value={values.GYDS_MAIN_NODE_IP} onChange={e => set('GYDS_MAIN_NODE_IP')(e.target.value)} placeholder="203.0.113.10" className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="All node enode URLs" hint="Comma/newline-separated enode URLs for your nodes (saved as GYDS_NODE_ENODES).">
              <Input value={values.GYDS_NODE_ENODES} onChange={e => set('GYDS_NODE_ENODES')(e.target.value)} placeholder="enode://...,enode://..." className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="FULL node enode URLs" hint="Comma-separated FULL node enode URLs (used by lite nodes for peering).">
              <Input value={values.GYDS_FULL_NODE_ENODES} onChange={e => set('GYDS_FULL_NODE_ENODES')(e.target.value)} placeholder="enode://...@FULL_IP:30303" className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="FULL node IPs" hint="Comma-separated FULL node IPs; derived from FULL enode URLs when left blank.">
              <Input value={values.GYDS_FULL_NODE_IPS} onChange={e => set('GYDS_FULL_NODE_IPS')(e.target.value)} placeholder="203.0.113.11,203.0.113.12" className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="genesis.json file path" hint="Absolute path on this server to the MAIN node's genesis.json used when building other node roles.">
              <Input value={values.GYDS_GENESIS_FILE} onChange={e => set('GYDS_GENESIS_FILE')(e.target.value)} placeholder="/etc/gyds/genesis.json" className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {([
              ['GYDS_GENESIS_RPC_URL', 'Genesis / MAIN RPC URL'],
              ['GYDS_MAIN_NODE_RPC_URL', 'MAIN node RPC URL'],
              ['GYDS_NODE_RPC_URLS', 'All node RPC URLs'],
              ['GYDS_FULLNODE_RPC_URLS', 'Fullnode RPC URLs'],
              ['GYDS_LITENODE_RPC_URLS', 'Litenode RPC URLs'],
              ['GYDS_RPC_NODE_URLS', 'RPC node URLs'],
              ['GYDS_BOOSTNODE_RPC_URLS', 'Boostnode RPC URLs'],
              ['GYDS_VALIDATOR_RPC_URLS', 'Validator RPC URLs'],
            ] as const).map(([key, label]) => (
              <Field key={key} label={label} hint={`Comma/newline separated http(s) JSON-RPC URLs (${key}).`}>
                <Input value={values[key]} onChange={e => set(key)(e.target.value)} placeholder="http://SERVER_IP:8545" className="bg-black/20 border-border/40 font-mono text-sm" />
              </Field>
            ))}
          </div>
        </div>

        <div className="pt-2 border-t border-border/20 space-y-4">
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Server auto-updates &amp; DeFi custody</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="Enable server-side updates" hint="Set to true to allow the admin Update button in production (requires ENABLE_SERVER_UPDATES=true and a writable update state directory).">
              <Input value={values.ENABLE_SERVER_UPDATES} onChange={e => set('ENABLE_SERVER_UPDATES')(e.target.value)} placeholder="true" className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="Dashboard update state directory" hint="Private state directory outside the app folder for update status/logs/locks.">
              <Input value={values.DASHBOARD_UPDATE_STATE_DIR} onChange={e => set('DASHBOARD_UPDATE_STATE_DIR')(e.target.value)} placeholder="/var/lib/gydschain-updates" className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="Dashboard app directory" hint="Deployed dashboard checkout used by the update worker.">
              <Input value={values.DASHBOARD_APP_DIR} onChange={e => set('DASHBOARD_APP_DIR')(e.target.value)} placeholder="/var/www/gydschain" className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="DeFi custody address" hint="Address that receives verified ledger escrow deposits (GYDS_DEFI_CUSTODY_ADDRESS).">
              <Input value={values.GYDS_DEFI_CUSTODY_ADDRESS} onChange={e => set('GYDS_DEFI_CUSTODY_ADDRESS')(e.target.value)} placeholder="0x..." className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="Vault contracts JSON" hint="JSON list of configured vaults for live totalAssets/capacity/currentApyBps reads (GYDS_VAULT_CONTRACTS).">
              <Input value={values.GYDS_VAULT_CONTRACTS} onChange={e => set('GYDS_VAULT_CONTRACTS')(e.target.value)} placeholder='[{"id":"gyds-stake","name":"GYDS Vault","token":"GYDS","address":"0x..."}]' className="bg-black/20 border-border/40 font-mono text-sm" />
            </Field>
            <Field label="Bridge relayer secret" hint="Shared secret required by POST /api/bridge/relayer/confirm (BRIDGE_RELAYER_SECRET).">
              <SecretInput id="bridge-relayer-secret" value={values.BRIDGE_RELAYER_SECRET} onChange={set('BRIDGE_RELAYER_SECRET')} placeholder="long random secret" />
            </Field>
          </div>
        </div>

        <div className="pt-2 border-t border-border/20">
          <div className="flex items-center justify-between mb-2">
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide flex items-center gap-1.5">
              <Radio className="h-3.5 w-3.5" /> Live Reachability
            </p>
            <Button variant="outline" size="sm" onClick={checkHealth} disabled={healthLoading}>
              <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${healthLoading ? 'animate-spin' : ''}`} />
              {healthLoading ? 'Checking…' : 'Check now'}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground mb-2">
            Save first if you changed the URLs above — this checks whatever is currently active on the server.
          </p>
          {health && (
            <div className="space-y-1.5">
              {health.map((h) => (
                <div
                  key={h.url}
                  className={`flex items-center justify-between gap-3 p-2 rounded-lg text-xs font-mono border ${
                    h.ok ? 'bg-green-500/5 border-green-500/20 text-green-400' : 'bg-red-500/5 border-red-500/20 text-red-400'
                  }`}
                >
                  <span className="truncate">{h.url}</span>
                  <span className="shrink-0 flex items-center gap-1.5">
                    {h.ok ? (
                      <><CheckCircle2 className="h-3.5 w-3.5" /> {h.latencyMs}ms · chain {h.chainId} · block {h.blockNumber}</>
                    ) : (
                      <><AlertCircle className="h-3.5 w-3.5" /> {h.error}</>
                    )}
                  </span>
                </div>
              ))}
              {healthCheckedAt && (
                <p className="text-xs text-muted-foreground pt-1">Checked at {new Date(healthCheckedAt).toLocaleTimeString()}</p>
              )}
            </div>
          )}
        </div>
      </Section>

      <Section icon={Radio} title="DeFi Contracts" desc="Runtime DEX addresses used by the swap interface">
        <p className="text-xs text-amber-300/90">
          Addresses must be deployed on chain 198282. GYD/USDT and GYDS/USDT trading also requires real token contracts, created pairs, and funded liquidity. Do not enter placeholder addresses.
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="Wrapped GYDS (WGYDS)">
            <Input value={values.GYDS_SWAP_WGYDS_ADDRESS} onChange={e => set('GYDS_SWAP_WGYDS_ADDRESS')(e.target.value)} placeholder="0x…" className="bg-black/20 border-border/40 font-mono text-sm" />
          </Field>
          <Field label="GydsSwap Factory">
            <Input value={values.GYDS_SWAP_FACTORY_ADDRESS} onChange={e => set('GYDS_SWAP_FACTORY_ADDRESS')(e.target.value)} placeholder="0x…" className="bg-black/20 border-border/40 font-mono text-sm" />
          </Field>
          <Field label="GydsSwap Router">
            <Input value={values.GYDS_SWAP_ROUTER_ADDRESS} onChange={e => set('GYDS_SWAP_ROUTER_ADDRESS')(e.target.value)} placeholder="0x…" className="bg-black/20 border-border/40 font-mono text-sm" />
          </Field>
          <Field label="GydsSwap Farm (optional)">
            <Input value={values.GYDS_SWAP_FARM_ADDRESS} onChange={e => set('GYDS_SWAP_FARM_ADDRESS')(e.target.value)} placeholder="0x…" className="bg-black/20 border-border/40 font-mono text-sm" />
          </Field>
          <Field label="USDT ERC-20 contract">
            <Input value={values.GYDS_USDT_TOKEN_ADDRESS} onChange={e => set('GYDS_USDT_TOKEN_ADDRESS')(e.target.value)} placeholder="Actual USDT contract on GYDS mainnet" className="bg-black/20 border-border/40 font-mono text-sm" />
          </Field>
          <Field label="GYD ERC-20 contract">
            <Input value={values.GYDS_GYD_TOKEN_ADDRESS} onChange={e => set('GYDS_GYD_TOKEN_ADDRESS')(e.target.value)} placeholder="Actual GYD ERC-20 contract on GYDS mainnet" className="bg-black/20 border-border/40 font-mono text-sm" />
          </Field>
        </div>
      </Section>

      <Section icon={Wallet} title="Treasury (real on-chain mint funding)" desc="Fund mints as real transfers from a genesis-funded account instead of database-only records" defaultOpen={true}>
        <div className={`flex items-center justify-between gap-3 p-3 rounded-lg text-sm border ${
          treasury?.configured
            ? (treasury.balanceError ? 'bg-amber-500/10 border-amber-500/20 text-amber-400' : 'bg-green-500/10 border-green-500/20 text-green-400')
            : 'bg-white/5 border-border/30 text-muted-foreground'
        }`}>
          {treasuryLoading ? (
            <span className="flex items-center gap-2"><RefreshCw className="h-4 w-4 animate-spin" /> Checking treasury status…</span>
          ) : treasury?.configured ? (
            <div className="font-mono text-xs space-y-0.5">
              <p className="text-foreground/90 font-semibold">Configured — {treasury.address}</p>
              {treasury.balanceError ? (
                <p>Could not read balance: {treasury.balanceError}</p>
              ) : (
                <p>Balance: {treasury.balance} GYDS {Number(treasury.balance) === 0 && '— fund this address on-chain for mints to succeed'}</p>
              )}
            </div>
          ) : (
            <p>No treasury key configured yet. Mints will keep using database-only records until one is set below.</p>
          )}
          <Button variant="outline" size="sm" onClick={loadTreasury} disabled={treasuryLoading}>
            <RefreshCw className={`h-3.5 w-3.5 ${treasuryLoading ? 'animate-spin' : ''}`} />
          </Button>
        </div>

        <div className="p-3 rounded-lg bg-black/20 border border-border/30 space-y-2">
          <p className="text-xs text-muted-foreground">Don't have a treasury account yet? Generate one, fund the address with real GYDS at genesis, then load its key below.</p>
          <Button variant="outline" size="sm" onClick={generateWallet} disabled={generating}>
            {generating ? 'Generating…' : 'Generate new treasury wallet'}
          </Button>
          {generated && (
            <div className="mt-2 p-3 rounded-lg bg-red-500/10 border border-red-500/30 space-y-2">
              <p className="text-xs text-red-400 font-semibold">Shown once — copy this now. It is not stored anywhere until you save it below.</p>
              <p className="text-xs font-mono break-all"><span className="text-muted-foreground">Address: </span>{generated.address}</p>
              <p className="text-xs font-mono break-all"><span className="text-muted-foreground">Private key: </span>{generated.privateKey}</p>
              <Button size="sm" onClick={useGeneratedKey}>Load into field below</Button>
            </div>
          )}
        </div>

        <Field label="Treasury Private Key" hint="Server-side only, never sent to the browser after saving. Used to sign real mint transfers.">
          <SecretInput
            id="TREASURY_PRIVATE_KEY"
            value={values.TREASURY_PRIVATE_KEY || (keysSet.TREASURY_PRIVATE_KEY ? MASKED : '')}
            onChange={set('TREASURY_PRIVATE_KEY')}
            placeholder="0x..."
          />
        </Field>
      </Section>

      <GlassCard className="p-4 bg-secondary/10">
        <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-3">Currently Set</h3>
        <div className="flex flex-wrap gap-2">
          {(Object.entries(keysSet) as [keyof ConfigValues, boolean][]).map(([k, set]) => (
            set && (
              <Badge key={k} variant="outline" className="text-xs font-mono border-green-500/30 text-green-400 bg-green-500/5">
                {k}
              </Badge>
            )
          ))}
          {Object.values(keysSet).every(v => !v) && (
            <p className="text-xs text-muted-foreground">No optional config set yet. Fill in the fields above and click Save & Apply.</p>
          )}
        </div>
      </GlassCard>

      <div className="flex justify-end pt-2">
        <Button onClick={save} disabled={saving} size="lg" className="gap-2 bg-primary hover:bg-primary/90 min-w-[160px]">
          <Save className="h-4 w-4" />
          {saving ? 'Saving…' : 'Save & Apply'}
        </Button>
      </div>
    </div>
  );
}
