import { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { GlassCard } from '@/components/ui/GlassCard';
import { List, LayoutGrid, Search, Wallet, Loader2, Plus, Repeat, RefreshCw } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';

interface CanonicalPosition {
  source: string;
  id: string;
  kind: string;
  symbol: string;
  amount: number;
  status: string;
  createdAt: string;
  side?: string;
  leverage?: number;
  entry_price?: number;
  pnl?: number | null;
  question?: string;
  poolId?: string;
  launchId?: string;
  tokenAmount?: number;
}

interface PortfolioProps {
  onViewPosition?: (position: any) => void;
}

const SOURCE_LABELS: Record<string, string> = {
  staking: 'Staking',
  vault: 'Vault',
  farm: 'LP Farm',
  perp: 'Perpetual',
  prediction: 'Prediction',
  order: 'Order',
  launch: 'Launchpad',
  bridge: 'Bridge',
};

export const Portfolio = ({ onViewPosition }: PortfolioProps) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [positions, setPositions] = useState<CanonicalPosition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { user } = useAuth();
  const navigate = useNavigate();

  const loadPositions = useCallback(async () => {
    if (!user) { setPositions([]); setLoading(false); return; }
    try {
      setError('');
      const res = await fetch('/api/defi/portfolio', { credentials: 'include', cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Portfolio request failed (${res.status})`);
      setPositions(Array.isArray(data) ? data : []);
    } catch (e: any) {
      setPositions([]);
      setError(e?.message || 'Portfolio positions are temporarily unavailable.');
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    loadPositions();
    const refresh = window.setInterval(loadPositions, 30000);
    return () => window.clearInterval(refresh);
  }, [loadPositions]);

  const filteredPositions = useMemo(() => positions.filter((pos) =>
    `${pos.symbol} ${pos.source} ${pos.kind} ${pos.status} ${pos.question ?? ''}`
      .toLowerCase()
      .includes(searchQuery.toLowerCase()),
  ), [positions, searchQuery]);

  const counts = useMemo(() => {
    const active = positions.filter((p) => !['closed', 'cancelled', 'lost', 'refunded', 'withdrawn', 'failed'].includes(String(p.status).toLowerCase()));
    return { active: active.length, total: positions.length };
  }, [positions]);

  const openPosition = (position: CanonicalPosition) => {
    if (!onViewPosition) return;
    onViewPosition({
      id: position.id,
      tokenA: { symbol: position.symbol },
      tokenB: { symbol: SOURCE_LABELS[position.source] ?? position.source },
      balance: Number(position.amount) || 0,
      pendingYield: 0,
      priceRatio: 1,
      rangeMin: 0,
      rangeMax: Infinity,
      address: position.id,
      fee: '—',
      canonical: position,
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold">Portfolio</h1>
          <p className="text-xs text-muted-foreground">Canonical positions indexed from protocol records</p>
        </div>
        <Button variant="ghost" size="icon" onClick={loadPositions} disabled={loading} aria-label="Refresh positions">
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <GlassCard className="p-4 text-center">
          <span className="text-xs text-muted-foreground uppercase">Active Positions</span>
          <span className="block text-2xl font-bold">{counts.active}</span>
        </GlassCard>
        <GlassCard className="p-4 text-center">
          <span className="text-xs text-muted-foreground uppercase">All Records</span>
          <span className="block text-2xl font-bold">{counts.total}</span>
        </GlassCard>
      </div>

      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" onClick={() => setShowSearch(!showSearch)} aria-label="Search positions">
          <Search className="h-5 w-5" />
        </Button>
        {showSearch && (
          <input
            type="text"
            placeholder="Search positions..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="flex-1 bg-secondary/30 rounded-md px-3 py-1.5 text-sm border focus:outline-none"
            autoFocus
          />
        )}
        {!showSearch && <div className="flex-1" />}
        <div className="flex items-center bg-secondary/50 rounded-lg p-1">
          <Button variant={viewMode === 'list' ? 'secondary' : 'ghost'} size="icon" onClick={() => setViewMode('list')} className="h-8 w-8" aria-label="List view"><List className="h-4 w-4" /></Button>
          <Button variant={viewMode === 'grid' ? 'secondary' : 'ghost'} size="icon" onClick={() => setViewMode('grid')} className="h-8 w-8" aria-label="Grid view"><LayoutGrid className="h-4 w-4" /></Button>
        </div>
      </div>

      {loading ? (
        <GlassCard className="p-12 text-center"><Loader2 className="h-8 w-8 animate-spin mx-auto mb-4" />Loading positions...</GlassCard>
      ) : error ? (
        <GlassCard className="p-8 text-center text-sm text-destructive">{error}</GlassCard>
      ) : filteredPositions.length === 0 ? (
        <GlassCard className="p-12 text-center space-y-4 border-dashed">
          <Wallet className="h-12 w-12 mx-auto text-muted-foreground opacity-50" />
          <div>
            <p className="font-medium">No positions found</p>
            <p className="text-sm text-muted-foreground">Protocol positions you open will appear here.</p>
          </div>
          <div className="flex gap-2 justify-center">
            <Button className="gap-2" onClick={() => navigate('/defi', { state: { tab: 'pools' } })}>
              <Plus className="h-4 w-4" /> Add Liquidity
            </Button>
            <Button variant="outline" className="gap-2" onClick={() => navigate('/defi', { state: { tab: 'swap' } })}>
              <Repeat className="h-4 w-4" /> Swap Tokens
            </Button>
          </div>
        </GlassCard>
      ) : (
        <div className={viewMode === 'grid' ? 'grid grid-cols-1 sm:grid-cols-2 gap-3' : 'space-y-3'}>
          {filteredPositions.map((position) => (
            <button
              key={`${position.source}-${position.id}`}
              type="button"
              onClick={() => openPosition(position)}
              className="w-full text-left flex items-center justify-between p-4 rounded-xl bg-card/50 border border-border/30 hover:border-primary/30 transition-all"
            >
              <div className="min-w-0">
                <div className="font-semibold flex items-center gap-2">
                  {position.symbol}
                  <Badge variant="secondary" className="text-[10px] px-1 h-4">
                    {SOURCE_LABELS[position.source] ?? position.source}
                  </Badge>
                </div>
                <div className="text-xs text-muted-foreground truncate">
                  {position.question ?? `${position.kind}${position.side ? ` · ${position.side}` : ''}${position.leverage ? ` · ${position.leverage}x` : ''}`}
                </div>
              </div>
              <div className="text-right shrink-0 pl-2">
                <div className="font-mono text-sm">{Number(position.amount).toLocaleString(undefined, { maximumFractionDigits: 6 })}</div>
                <Badge variant="outline" className="text-[10px] mt-1">{position.status}</Badge>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
