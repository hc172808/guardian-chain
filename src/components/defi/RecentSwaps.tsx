import { useState, useEffect } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { Badge } from '@/components/ui/badge';
import { ArrowRight, Clock } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';

interface SwapTx {
  id: string;
  amount_in: number;
  amount_out: number;
  token_in: string;
  token_out: string;
  tx_hash: string;
  created_at: string;
}

export const RecentSwaps = () => {
  const { user } = useAuth();
  const [swaps, setSwaps] = useState<SwapTx[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!user) { setSwaps([]); setLoading(false); return; }

    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/defi/recent-swaps', { credentials: 'include', cache: 'no-store' });
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const data = await res.json();
        if (!cancelled) setSwaps(Array.isArray(data) ? data : []);
      } catch {
        if (!cancelled) setSwaps([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    load();
    const refresh = window.setInterval(load, 15000);
    return () => { cancelled = true; window.clearInterval(refresh); };
  }, [user]);

  if (!user || (swaps.length === 0 && !loading)) return null;

  return (
    <div className="space-y-3 pt-2">
      <div className="flex items-center gap-2">
        <Clock className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-semibold text-muted-foreground">Recent Swaps</span>
      </div>

      {loading ? (
        <div className="text-sm text-muted-foreground text-center py-3">Loading...</div>
      ) : (
        <div className="space-y-2">
          {swaps.map((tx) => (
            <div
              key={tx.id}
              className="flex items-center justify-between p-3 rounded-xl bg-card/50 border border-border/30"
            >
              <div className="flex items-center gap-2 min-w-0">
                <div className="flex items-center gap-1 text-sm font-medium truncate">
                  <span className="truncate max-w-[90px]">{tx.token_in} → {tx.token_out}</span>
                  <ArrowRight className="h-3 w-3 text-muted-foreground shrink-0" />
                </div>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <div className="text-right">
                  <div className="text-sm font-semibold">{Number(tx.amount_out).toFixed(4)}</div>
                  <div className="text-xs text-muted-foreground">
                    {formatDistanceToNow(new Date(tx.created_at), { addSuffix: true })}
                  </div>
                </div>
                <Badge variant="secondary" className="text-primary bg-primary/10">
                  confirmed
                </Badge>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
