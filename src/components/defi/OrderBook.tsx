import { useState, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { GlassCard } from '@/components/ui/GlassCard';
import { ArrowDown, ArrowUp, RefreshCw, ChevronDown, Activity, BarChart3 } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type OrderSide = 'buy' | 'sell';
type OrderType = 'limit' | 'market' | 'stop-limit' | 'twap' | 'iceberg';

interface BookLevel {
  price: number;
  size: number;
  total: number;
  depth: number;
}

interface MyOrder {
  id: string;
  side: string;
  orderType: string;
  price: string | null;
  amount: string;
  filled: string;
  status: string;
  createdAt: string;
}

const PAIRS = ['GYDS/USDT', 'GYDS/ETH', 'GYD/USDT'];

const mapBookLevels = (levels: any[] | undefined): BookLevel[] => {
  if (!Array.isArray(levels)) return [];
  const max = levels.reduce((highest, level) => Math.max(highest, Number(level.cumulative) || 0), 0);
  return levels.map(level => {
    const total = Number(level.cumulative) || 0;
    return {
      price: Number(level.price) || 0,
      size: Number(level.volume) || 0,
      total,
      depth: max > 0 ? total / max : 0,
    };
  });
};

export const OrderBook = () => {
  const { user } = useAuth();
  const { toast } = useToast();

  const [pair, setPair] = useState('GYDS/USDT');
  const [midPrice, setMidPrice] = useState<number | null>(null);
  const [stats, setStats] = useState<{ change: number | null; volume: string }>({ change: null, volume: '—' });
  const [asks, setAsks] = useState<BookLevel[]>([]);
  const [bids, setBids] = useState<BookLevel[]>([]);
  const [side, setSide] = useState<OrderSide>('buy');
  const [type, setType] = useState<OrderType>('limit');
  const [price, setPrice] = useState('');
  const [amount, setAmount] = useState('');
  const [stopPrice, setStopPrice] = useState('');
  const [placing, setPlacing] = useState(false);
  const [myOrders, setMyOrders] = useState<MyOrder[]>([]);
  const [trades, setTrades] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchPrice = useCallback(async () => {
    try {
      const res = await fetch('/api/defi/prices', { cache: 'no-store' });
      if (!res.ok) {
        setMidPrice(null);
        return;
      }
      const data = await res.json();
      const prices = data?.prices ?? {};
      const [base, quote] = pair.split('/');
      const basePrice = Number(prices[`${base}/USD`]);
      const quotePrice = quote === 'USD' ? 1 : Number(prices[`${quote}/USD`] ?? prices[`${base}/${quote}`]);
      const newPrice = Number.isFinite(basePrice) && Number.isFinite(quotePrice) && quotePrice > 0
        ? basePrice / quotePrice
        : Number(prices[pair]);
      if (Number.isFinite(newPrice) && newPrice > 0) {
        setMidPrice(newPrice);
        setPrice((current) => current || newPrice.toString());
      } else {
        setMidPrice(null);
      }
    } catch (e) {
      console.error('[orderbook] Price fetch failed', e);
      setMidPrice(null);
    }
  }, [pair]);

  const fetchStats = useCallback(async () => {
    try {
      const res = await fetch('/api/network-stats');
      if (!res.ok) {
        setStats({ change: null, volume: '—' });
        return;
      }
      const data = await res.json();
      setStats({ change: null, volume: data.volume24h ?? '—' });
    } catch {
      setStats({ change: null, volume: '—' });
    }
  }, []);

  useEffect(() => {
    fetchPrice();
    fetchStats();
    const t = setInterval(fetchPrice, 10000);
    return () => clearInterval(t);
  }, [fetchPrice, fetchStats]);

  const fetchDepth = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/orderbook/depth?pair=${encodeURIComponent(pair)}`);
      if (!res.ok) throw new Error(`Orderbook request failed (${res.status})`);
      const data = await res.json();
      const nextAsks = mapBookLevels(data.asks);
      const nextBids = mapBookLevels(data.bids);
      setAsks(nextAsks);
      setBids(nextBids);
      setTrades(Array.isArray(data.trades) ? data.trades : []);

      if (nextAsks[0] && nextBids[0]) {
        setMidPrice((nextAsks[0].price + nextBids[0].price) / 2);
      }
    } catch (error) {
      console.error('Orderbook fetch failed:', error);
      setAsks([]);
      setBids([]);
      setTrades([]);
    } finally {
      setLoading(false);
    }
  }, [pair]);

  useEffect(() => {
    fetchDepth();
    const refresh = setInterval(fetchDepth, 3000);
    return () => clearInterval(refresh);
  }, [fetchDepth]);

  const placeOrder = async () => {
    if (!user) { toast({ title: 'Sign in to trade', variant: 'destructive' }); return; }
    setPlacing(true);
    try {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          side,
          orderType: type,
          pair,
          amount,
          price: type === 'market' ? null : price,
          stopPrice: type === 'stop-limit' ? stopPrice : null,
        }),
      });
      if (res.ok) {
        toast({ title: "Order placed" });
        setAmount('');
        await fetchDepth();
      } else throw new Error();
    } catch (err) { toast({ title: "Order failed", variant: "destructive" }); }
    finally { setPlacing(false); }
  };

  const fmtPrice = (p: number | null) => p === null || !Number.isFinite(p)
    ? '—'
    : p.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 8 });

  return (
    <div className="space-y-4">
      {/* Ticker Header */}
      <GlassCard className="p-4 flex flex-wrap items-center justify-between gap-4 border-primary/20">
        <div className="flex items-center gap-4">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className="text-xl font-bold flex items-center gap-2 px-0 hover:bg-transparent">
                {pair} <ChevronDown className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-48">
              {PAIRS.map(p => <DropdownMenuItem key={p} onClick={() => setPair(p)}>{p}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="h-8 w-px bg-border/50 hidden sm:block" />
          <div>
            <div className="text-2xl font-mono font-bold text-primary">${fmtPrice(midPrice)}</div>
            <div className={cn("text-xs font-medium flex items-center gap-1", stats.change === null ? "text-muted-foreground" : stats.change >= 0 ? "text-emerald-400" : "text-red-400")}>
              {stats.change === null ? '24h change unavailable' : (
                <>
                  {stats.change >= 0 ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />}
                  {Math.abs(stats.change)}% (24h)
                </>
              )}
            </div>
          </div>
        </div>
        <div className="flex gap-8">
          <div className="hidden md:block">
            <div className="text-xs text-muted-foreground uppercase flex items-center gap-1"><Activity className="h-3 w-3" /> 24h Volume</div>
            <div className="font-mono font-semibold">${stats.volume}</div>
          </div>
          <div className="hidden lg:block">
            <div className="text-xs text-muted-foreground uppercase flex items-center gap-1"><BarChart3 className="h-3 w-3" /> Oracle Price</div>
            <div className="font-mono font-semibold">{midPrice === null ? 'Unavailable' : 'Live'}</div>
          </div>
        </div>
      </GlassCard>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Order Book Visualization */}
        <div className="lg:col-span-8 space-y-4">
          <GlassCard className="p-0 overflow-hidden">
            <div className="grid grid-cols-3 p-3 text-[10px] text-muted-foreground uppercase font-bold border-b border-border/10">
              <span>Price</span>
              <span className="text-right">Size</span>
              <span className="text-right">Total</span>
            </div>
            <div className="flex flex-col">
              {[...asks].reverse().map((o, i) => (
                <div key={i} className="relative grid grid-cols-3 p-2 text-xs font-mono group cursor-pointer hover:bg-red-500/5" onClick={() => setPrice(o.price.toString())}>
                  <div className="absolute inset-y-0 right-0 bg-red-500/10 transition-all group-hover:bg-red-500/20" style={{ width: `${o.depth * 100}%` }} />
                  <span className="text-red-400 z-10">{o.price.toFixed(8)}</span>
                  <span className="text-right z-10">{o.size.toFixed(2)}</span>
                  <span className="text-right text-muted-foreground z-10">{o.total.toFixed(2)}</span>
                </div>
              ))}
              <div className="p-3 flex items-center justify-center gap-4 border-y border-border/10 bg-muted/20">
                <span className="text-lg font-bold font-mono text-primary">${fmtPrice(midPrice)}</span>
              </div>
              {bids.map((o, i) => (
                <div key={i} className="relative grid grid-cols-3 p-2 text-xs font-mono group cursor-pointer hover:bg-emerald-500/5" onClick={() => setPrice(o.price.toString())}>
                  <div className="absolute inset-y-0 right-0 bg-emerald-500/10 transition-all group-hover:bg-emerald-500/20" style={{ width: `${o.depth * 100}%` }} />
                  <span className="text-emerald-400 z-10">{o.price.toFixed(8)}</span>
                  <span className="text-right z-10">{o.size.toFixed(2)}</span>
                  <span className="text-right text-muted-foreground z-10">{o.total.toFixed(2)}</span>
                </div>
              ))}
            </div>
          </GlassCard>
        </div>

        {/* Trading Form */}
        <div className="lg:col-span-4 space-y-4">
          <GlassCard className="p-4 space-y-4">
            <div className="flex gap-1 p-1 bg-muted/30 rounded-lg">
              <Button className={cn("flex-1", side === 'buy' ? "bg-emerald-600" : "bg-transparent")} onClick={() => setSide('buy')}>Buy</Button>
              <Button className={cn("flex-1", side === 'sell' ? "bg-red-600" : "bg-transparent")} onClick={() => setSide('sell')}>Sell</Button>
            </div>
            <div className="grid grid-cols-3 gap-1">
              {['limit', 'market', 'stop-limit'].map(t => (
                <button key={t} className={cn("text-[10px] py-1 border rounded uppercase", type === t ? "border-primary text-primary bg-primary/5" : "text-muted-foreground")} onClick={() => setType(t as any)}>{t}</button>
              ))}
            </div>
            <div className="space-y-3">
              <div>
                <label className="text-xs text-muted-foreground">Price (USDT)</label>
                <Input value={price} onChange={e => setPrice(e.target.value)} disabled={type === 'market'} className="font-mono" />
              </div>
              {type === 'stop-limit' && (
                <div>
                  <label className="text-xs text-muted-foreground">Stop price (USDT)</label>
                  <Input value={stopPrice} onChange={e => setStopPrice(e.target.value)} className="font-mono" />
                </div>
              )}
              <div>
                <label className="text-xs text-muted-foreground">Amount ({pair.split('/')[0]})</label>
                <Input value={amount} onChange={e => setAmount(e.target.value)} type="number" placeholder="0.00" className="font-mono" />
              </div>
              <Button className={cn("w-full h-12 font-bold", side === 'buy' ? "bg-emerald-600" : "bg-red-600")} onClick={placeOrder} disabled={placing || !amount || (type === 'stop-limit' && !stopPrice)}>
                {placing ? <RefreshCw className="animate-spin mr-2 h-4 w-4" /> : `${side.toUpperCase()} ${pair.split('/')[0]}`}
              </Button>
            </div>
          </GlassCard>

          <GlassCard className="p-4">
            <h3 className="text-sm font-bold mb-3">Recent Trades</h3>
            <div className="space-y-1">
              {trades.length === 0 ? (
                <p className="text-xs text-muted-foreground">No completed trades yet.</p>
              ) : trades.map((t, i) => (
                <div key={i} className="flex justify-between text-[10px] font-mono">
                  <span className={t.side === 'buy' ? 'text-emerald-400' : 'text-red-400'}>{parseFloat(t.price).toFixed(8)}</span>
                  <span className="text-muted-foreground">{parseFloat(t.amount).toFixed(2)}</span>
                  <span className="text-[8px] text-muted-foreground/50">{new Date(t.executed_at).toLocaleTimeString()}</span>
                </div>
              ))}
            </div>
          </GlassCard>
        </div>
      </div>
    </div>
  );
};
