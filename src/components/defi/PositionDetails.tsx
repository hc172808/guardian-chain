import { Badge } from '@/components/ui/badge';
import { GlassCard } from '@/components/ui/GlassCard';

interface PositionDetailsProps {
  position?: {
    id?: string;
    source?: string;
    kind?: string;
    symbol?: string;
    status?: string;
    createdAt?: string;
    amount?: number;
    question?: string;
    side?: string;
    leverage?: number;
    entry_price?: number;
    pnl?: number | null;
    canonical?: Record<string, any>;
    tokenA?: { symbol: string };
    tokenB?: { symbol: string };
    balance?: number;
    address?: string;
    fee?: string;
  };
}

export const PositionDetails = ({ position }: PositionDetailsProps) => {
  if (!position) {
    return (
      <GlassCard className="p-8 text-center text-sm text-muted-foreground">
        No position selected.
      </GlassCard>
    );
  }
  const canonical = position.canonical ?? position;
  const label = canonical.kind ?? position.source ?? 'position';
  const symbol = canonical.symbol ?? position.tokenA?.symbol ?? '—';
  const amount = Number(canonical.amount ?? position.balance ?? 0);
  return (
    <div className="space-y-4">
      <GlassCard className="p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-lg font-bold">{symbol}</h1>
            <p className="text-xs text-muted-foreground capitalize">{String(label).replace(/_/g, ' ')}</p>
          </div>
          <Badge variant="outline">{canonical.status ?? 'unknown'}</Badge>
        </div>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <span className="text-muted-foreground">Amount</span>
          <span className="font-mono text-right">{amount.toLocaleString(undefined, { maximumFractionDigits: 8 })}</span>
          {canonical.side && (<><span className="text-muted-foreground">Side</span><span className="font-mono text-right capitalize">{canonical.side}</span></>)}
          {canonical.leverage && (<><span className="text-muted-foreground">Leverage</span><span className="font-mono text-right">{canonical.leverage}x</span></>)}
          {canonical.entry_price != null && (<><span className="text-muted-foreground">Entry price</span><span className="font-mono text-right">{Number(canonical.entry_price).toFixed(8)}</span></>)}
          {canonical.pnl != null && (<><span className="text-muted-foreground">PnL</span><span className="font-mono text-right">{Number(canonical.pnl).toFixed(6)}</span></>)}
          {canonical.question && (<><span className="text-muted-foreground">Market</span><span className="text-right">{canonical.question}</span></>)}
          {canonical.createdAt && (<><span className="text-muted-foreground">Opened</span><span className="font-mono text-right text-xs">{new Date(canonical.createdAt).toLocaleString()}</span></>)}
          {canonical.id && (<><span className="text-muted-foreground">ID</span><span className="font-mono text-right text-[10px] break-all">{canonical.id}</span></>)}
        </div>
        <p className="text-xs text-muted-foreground">
          Positions are read from the canonical protocol ledger. Deposits, withdrawals, trading and settlement use their dedicated on-chain or protocol actions.
        </p>
      </GlassCard>
    </div>
  );
};
