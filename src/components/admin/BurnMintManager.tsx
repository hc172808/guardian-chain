import { useState, useEffect } from 'react';
import { GlassCard } from '../ui/GlassCard';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Badge } from '../ui/badge';
import { useToast } from '@/hooks/use-toast';
import { api } from '@/lib/api';
import { useAuth } from '@/contexts/AuthContext';
import { BURN_ADDRESS, TOKENOMICS } from '@/config/wallets';
import { 
  Flame, 
  Coins, 
  DollarSign, 
  TrendingUp, 
  History,
  Loader2,
  CheckCircle,
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { useNetwork, NetworkKind } from '@/contexts/NetworkContext';

interface TokenOperation {
  id: string;
  operation_type: 'burn' | 'mint';
  amount: number;
  usdt_amount: number;
  wallet_address: string;
  tx_hash: string | null;
  status: string;
  created_at: string;
  network: string;
  on_chain: boolean;
  on_chain_error: string | null;
}

interface TokenPrice {
  id?: string;
  price: number;
  total_supply: number;
  circulating_supply: number;
  burned_total: number;
}

interface TreasuryWallet {
  key: string;
  name: string;
  address: string;
  allocation: number;
  description: string;
  balance: number;
}

interface WalletConfigurationIssue {
  key: string;
  envVar: string;
  reason: 'missing' | 'invalid' | 'duplicate';
  message: string;
}

export const BurnMintManager = () => {
  const { user } = useAuth();
  const { toast } = useToast();
  const { selectedNetwork } = useNetwork();
  const network: NetworkKind = selectedNetwork === 'all' ? 'mainnet' : selectedNetwork;
  const [operations, setOperations] = useState<TokenOperation[]>([]);
  const [tokenPrice, setTokenPrice] = useState<TokenPrice | null>(null);
  const [reservedWallets, setReservedWallets] = useState<TreasuryWallet[]>([]);
  const [walletsConfigured, setWalletsConfigured] = useState(false);
  const [walletConfigIssues, setWalletConfigIssues] = useState<WalletConfigurationIssue[]>([]);
  const [loading, setLoading] = useState(true);
  const [processing, setProcessing] = useState(false);
  
  const [burnUsdtAmount, setBurnUsdtAmount] = useState('');
  const [mintAmount, setMintAmount] = useState('');
  const [mintAddress, setMintAddress] = useState('');
  const [gusdMintAmount, setGusdMintAmount] = useState('');
  const [gusdMintAddress, setGusdMintAddress] = useState('');
  const [gusdProcessing, setGusdProcessing] = useState(false);

  useEffect(() => {
    fetchData();
  }, []);

  const fetchData = async () => {
    try {
      const [ops, price, walletConfig] = await Promise.all([
        api.get('/api/token-operations'),
        api.get('/api/token-price'),
        api.get('/api/admin/treasury/wallets'),
      ]);
      setOperations(Array.isArray(ops) ? ops : []);
      if (price) setTokenPrice(price);
      setReservedWallets(Array.isArray(walletConfig?.wallets) ? walletConfig.wallets : []);
      setWalletsConfigured(walletConfig?.configured === true);
      setWalletConfigIssues(Array.isArray(walletConfig?.issues) ? walletConfig.issues : []);
    } catch {
      // ignore
    }
    setLoading(false);
  };

  const calculateMintFromBurn = (usdtAmount: number): number => {
    if (!tokenPrice) return 0;
    return usdtAmount / tokenPrice.price;
  };

  const notifyMintOutcome = (result: any, amount: number, token: string) => {
    if (result?.on_chain) {
      toast({
        title: `${token} transfer submitted on Mainnet`,
        description: `${amount.toLocaleString()} ${token} sent. Transaction: ${result.tx_hash ?? 'submitted'}`,
      });
      return;
    }

    toast({
      title: `${token} credit recorded off-chain`,
      description: `${result?.on_chain_error || 'No public-chain transfer was submitted.'} This may update the dashboard or a local test node, but it does not fund an external wallet.`,
    });
  };

  const handleBurnUsdt = async () => {
    if (!burnUsdtAmount) {
      toast({ title: 'Enter USDT amount', variant: 'destructive' });
      return;
    }
    const usdtNum = parseFloat(burnUsdtAmount);
    if (isNaN(usdtNum) || usdtNum <= 0) {
      toast({ title: 'Invalid amount', variant: 'destructive' });
      return;
    }
    const miningPoolAddress = reservedWallets.find((wallet) => wallet.key === 'miningPool')?.address;
    if (!walletsConfigured || !miningPoolAddress) {
      toast({ title: 'Treasury addresses are not configured', description: 'Configure all six recipient addresses on the server before using reserved-wallet burn and mint operations.', variant: 'destructive' });
      return;
    }
    setProcessing(true);
    const gydsToMint = calculateMintFromBurn(usdtNum);
    const txHash = '0x' + crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 32);
    try {
      await api.post('/api/token-operations', {
        operation_type: 'burn',
        amount: usdtNum,
        usdt_amount: usdtNum,
        wallet_address: BURN_ADDRESS,
        tx_hash: txHash,
        status: 'confirmed',
          network,
      });
      const mintResult = await api.post('/api/token-operations', {
        operation_type: 'mint',
        amount: gydsToMint,
        usdt_amount: usdtNum,
        wallet_address: miningPoolAddress,
        tx_hash: txHash + '-mint',
        status: 'confirmed',
          network,
      });
      if (tokenPrice) {
        await api.patch('/api/token-price', {
          circulating_supply: tokenPrice.circulating_supply + gydsToMint,
          burned_total: tokenPrice.burned_total + usdtNum,
        });
      }
      toast({
        title: mintResult?.on_chain ? 'GYDS transfer submitted on Mainnet' : 'Burn/mint recorded off-chain',
        description: mintResult?.on_chain
          ? `GYDS transfer submitted. The USDT burn is an internal ledger record. Transaction: ${mintResult.tx_hash ?? 'submitted'}`
          : `${mintResult?.on_chain_error || 'No public-chain transfer was submitted.'} The burn/mint entries are internal ledger records.`,
      });
      setBurnUsdtAmount('');
      fetchData();
    } catch (e: any) {
      toast({ title: 'Failed', description: e.message, variant: 'destructive' });
    }
    setProcessing(false);
  };

  const handleMint = async () => {
    if (!mintAmount || !mintAddress) {
      toast({ title: 'Fill all fields', variant: 'destructive' });
      return;
    }
    const amountNum = parseFloat(mintAmount);
    if (isNaN(amountNum) || amountNum <= 0) {
      toast({ title: 'Invalid amount', variant: 'destructive' });
      return;
    }
    setProcessing(true);
    const txHash = '0x' + crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 32);
    try {
      const result = await api.post('/api/token-operations', {
        operation_type: 'mint',
        amount: amountNum,
        usdt_amount: 0,
        wallet_address: mintAddress,
        tx_hash: txHash,
        status: 'confirmed',
        network,
      });
      notifyMintOutcome(result, amountNum, 'GYDS');
      setMintAmount('');
      setMintAddress('');
      fetchData();
    } catch (e: any) {
      toast({ title: 'Mint failed', description: e.message, variant: 'destructive' });
    }
    setProcessing(false);
  };

  const handleMintGusd = async () => {
    if (!gusdMintAmount || !gusdMintAddress) {
      toast({ title: 'Fill all fields', variant: 'destructive' });
      return;
    }
    const amountNum = parseFloat(gusdMintAmount);
    if (isNaN(amountNum) || amountNum <= 0) {
      toast({ title: 'Invalid amount', variant: 'destructive' });
      return;
    }
    setGusdProcessing(true);
    const txHash = '0x' + crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 32);
    try {
      const result = await api.post('/api/token-operations', {
        operation_type: 'mint_gusd',
        amount: amountNum,
        usdt_amount: amountNum,
        wallet_address: gusdMintAddress,
        tx_hash: txHash,
        status: 'confirmed',
        network,
      });
      notifyMintOutcome(result, amountNum, 'GUSD');
      setGusdMintAmount('');
      setGusdMintAddress('');
      fetchData();
    } catch (e: any) {
      toast({ title: 'Mint failed', description: e.message, variant: 'destructive' });
    }
    setGusdProcessing(false);
  };

  return (
    <div className="space-y-6">
      {!walletsConfigured && (
        <GlassCard className="p-4 border-amber-500/30 bg-amber-500/5 space-y-2">
          <p className="font-medium text-amber-300">Treasury recipient addresses are not configured</p>
          <p className="text-sm text-muted-foreground">Reserved-wallet burn/mint operations and wallet shortcuts are disabled until all six deployment addresses are valid.</p>
          {walletConfigIssues.length > 0 && (
            <ul className="space-y-1 text-xs text-muted-foreground">
              {walletConfigIssues.map((issue) => <li key={`${issue.key}:${issue.reason}`}>{issue.message}</li>)}
            </ul>
          )}
        </GlassCard>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <GlassCard className="p-4 text-center">
          <DollarSign className="h-6 w-6 mx-auto text-primary mb-2" />
          <p className="text-xs text-muted-foreground">GYDS Price</p>
          <p className="text-xl font-bold font-mono">${tokenPrice?.price?.toFixed(7) ?? TOKENOMICS.initialPrice}</p>
        </GlassCard>
        <GlassCard className="p-4 text-center">
          <Coins className="h-6 w-6 mx-auto text-neon-emerald mb-2" />
          <p className="text-xs text-muted-foreground">Total Supply</p>
          <p className="text-xl font-bold font-mono">{((tokenPrice?.total_supply || TOKENOMICS.maxSupply) / 1e9).toFixed(1)}B</p>
        </GlassCard>
        <GlassCard className="p-4 text-center">
          <TrendingUp className="h-6 w-6 mx-auto text-neon-amber mb-2" />
          <p className="text-xs text-muted-foreground">Circulating</p>
          <p className="text-xl font-bold font-mono">{((tokenPrice?.circulating_supply || 0) / 1e6).toFixed(2)}M</p>
        </GlassCard>
        <GlassCard className="p-4 text-center">
          <Flame className="h-6 w-6 mx-auto text-destructive mb-2" />
          <p className="text-xs text-muted-foreground">Total Burned</p>
          <p className="text-xl font-bold font-mono">${(tokenPrice?.burned_total || 0).toLocaleString()}</p>
        </GlassCard>
      </div>

      <Tabs defaultValue="burn" className="w-full">
        <TabsList className="grid w-full grid-cols-4">
          <TabsTrigger value="burn">Burn USDT</TabsTrigger>
          <TabsTrigger value="mint">Mint GYDS</TabsTrigger>
          <TabsTrigger value="gusd">Mint GUSD</TabsTrigger>
          <TabsTrigger value="history">History</TabsTrigger>
        </TabsList>

        <TabsContent value="burn">
          <GlassCard className="p-6">
            <h3 className="text-lg font-semibold flex items-center gap-2 mb-4">
              <Flame className="h-5 w-5 text-destructive" />
              Burn USDT to Mint GYDS
            </h3>
            <div className="space-y-4">
              <div>
                <Label>USDT Amount to Burn</Label>
                <Input type="number" value={burnUsdtAmount} onChange={(e) => setBurnUsdtAmount(e.target.value)} placeholder="1000" />
              </div>
              {burnUsdtAmount && parseFloat(burnUsdtAmount) > 0 && (
                <div className="p-4 rounded-lg bg-neon-emerald/10 border border-neon-emerald/30">
                  <p className="text-sm text-muted-foreground">Will mint:</p>
                  <p className="text-2xl font-bold text-neon-emerald font-mono">
                    {calculateMintFromBurn(parseFloat(burnUsdtAmount)).toLocaleString()} GYDS
                  </p>
                  <p className="text-xs text-muted-foreground mt-1">
                    Rate: 1 USDT = {(1 / (tokenPrice?.price || TOKENOMICS.initialPrice)).toLocaleString()} GYDS
                  </p>
                </div>
              )}
              <Button onClick={handleBurnUsdt} disabled={processing || !walletsConfigured} className="w-full gap-2 bg-destructive hover:bg-destructive/80">
                {processing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Flame className="h-4 w-4" />}
                Burn & Mint
              </Button>
            </div>
          </GlassCard>
        </TabsContent>

        <TabsContent value="mint">
          <GlassCard className="p-6">
            <h3 className="text-lg font-semibold flex items-center gap-2 mb-4">
              <Coins className="h-5 w-5 text-neon-emerald" />
              Direct Mint (Admin Only)
            </h3>
            <div className="space-y-4">
              <div>
                <Label>Amount (GYDS)</Label>
                <Input type="number" value={mintAmount} onChange={(e) => setMintAmount(e.target.value)} placeholder="1000000" />
              </div>
              <div>
                <Label>Destination Address</Label>
                <Input value={mintAddress} onChange={(e) => setMintAddress(e.target.value)} placeholder="0x..." />
                <div className="flex flex-wrap gap-2 mt-2">
                  {reservedWallets.filter((wallet) => wallet.address).map((wallet) => (
                    <Button key={wallet.key} variant="outline" size="sm" onClick={() => setMintAddress(wallet.address)} className="text-xs">
                      {wallet.name}
                    </Button>
                  ))}
                </div>
              </div>
              <Button onClick={handleMint} disabled={processing} className="w-full gap-2">
                {processing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Coins className="h-4 w-4" />}
                Mint GYDS
              </Button>
            </div>
          </GlassCard>
        </TabsContent>

        <TabsContent value="gusd">
          <GlassCard className="p-6">
            <h3 className="text-lg font-semibold flex items-center gap-2 mb-4">
              <DollarSign className="h-5 w-5 text-[#0A4FFF]" />
              Mint Guardian Dollar (GUSD) — Admin Only
            </h3>
            <p className="text-sm text-muted-foreground mb-4">
              GUSD is the reserve-backed stablecoin pegged 1:1 to USD. Only authorized issuers (admins) may mint.
            </p>
            <div className="space-y-4">
              <div>
                <Label>Amount (GUSD)</Label>
                <Input type="number" value={gusdMintAmount} onChange={(e) => setGusdMintAmount(e.target.value)} placeholder="1000" />
              </div>
              <div>
                <Label>Destination Address</Label>
                <Input value={gusdMintAddress} onChange={(e) => setGusdMintAddress(e.target.value)} placeholder="0x..." />
                <div className="flex flex-wrap gap-2 mt-2">
                  {reservedWallets.filter((wallet) => wallet.address).map((wallet) => (
                    <Button key={wallet.key} variant="outline" size="sm" onClick={() => setGusdMintAddress(wallet.address)} className="text-xs">
                      {wallet.name}
                    </Button>
                  ))}
                </div>
              </div>
              <Button
                onClick={handleMintGusd}
                disabled={gusdProcessing}
                className="w-full gap-2 bg-[#0A4FFF] hover:bg-[#0A4FFF]/80 text-white"
              >
                {gusdProcessing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Coins className="h-4 w-4" />}
                Mint GUSD
              </Button>
            </div>
          </GlassCard>
        </TabsContent>

        <TabsContent value="history">
          <GlassCard className="p-6">
            <h3 className="text-lg font-semibold flex items-center gap-2 mb-4">
              <History className="h-5 w-5" />
              Operation History
            </h3>
            {loading ? (
              <div className="text-center py-8"><Loader2 className="h-8 w-8 animate-spin mx-auto" /></div>
            ) : operations.length === 0 ? (
              <p className="text-center text-muted-foreground py-8">No operations yet</p>
            ) : (
              <div className="space-y-3 max-h-96 overflow-y-auto">
                {operations.map((op) => (
                  <div key={op.id} className="p-3 rounded-lg bg-secondary/30 border border-border/50">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {op.operation_type === 'burn' ? (
                          <Flame className="h-4 w-4 text-destructive" />
                        ) : (
                          <Coins className="h-4 w-4 text-neon-emerald" />
                        )}
                        <Badge variant={op.operation_type === 'burn' ? 'destructive' : 'default'}>
                          {op.operation_type.toUpperCase()}
                        </Badge>
                        <span className="font-mono text-sm">
                          {op.amount.toLocaleString()} {op.operation_type === 'burn' ? 'USDT' : op.operation_type.includes('gusd') ? 'GUSD' : 'GYDS'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        {op.status === 'confirmed' ? (
                          <CheckCircle className="h-4 w-4 text-neon-emerald" />
                        ) : (
                          <span className="text-xs text-muted-foreground">Ledger: {op.status}</span>
                        )}
                        <Badge variant="outline" className={op.on_chain ? 'border-neon-emerald text-neon-emerald' : 'text-muted-foreground'}>
                          {op.on_chain ? 'Chain transfer submitted' : 'Internal only'}
                        </Badge>
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground mt-1 font-mono">{(op.wallet_address ?? '').slice(0, 16)}...</p>
                    <p className="text-xs text-muted-foreground">
                      {op.on_chain && op.tx_hash
                        ? `Chain transaction: ${op.tx_hash}`
                        : op.on_chain_error || 'No public-chain transaction was sent.'}
                    </p>
                    <p className="text-xs text-muted-foreground">Network: {op.network}</p>
                    <p className="text-xs text-muted-foreground">{new Date(op.created_at).toLocaleString()}</p>
                  </div>
                ))}
              </div>
            )}
          </GlassCard>
        </TabsContent>
      </Tabs>
    </div>
  );
};
