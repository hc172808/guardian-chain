import { useEffect, useState } from 'react';

interface PriceSparklineProps {
  coinId: string;
  color?: string;
  width?: number;
  height?: number;
}

const COINGECKO_IDS: Record<string, string> = {
  ethereum: 'ethereum',
  bsc: 'binancecoin',
  polygon: 'matic-network',
  solana: 'solana',
};

// Simple SVG sparkline from 7-day price data
export const PriceSparkline = ({ coinId, color = 'hsl(var(--primary))', width = 60, height = 20 }: PriceSparklineProps) => {
  const [points, setPoints] = useState<number[]>([]);
  const [isUp, setIsUp] = useState(true);

  useEffect(() => {
    const geckoId = COINGECKO_IDS[coinId];
    if (!geckoId) return;

    const fetchSparkline = async () => {
      try {
        const res = await fetch(
          `https://api.coingecko.com/api/v3/coins/${geckoId}/market_chart?vs_currency=usd&days=7&interval=daily`
        );
        if (!res.ok) throw new Error('Failed');
        const data = await res.json();
        const prices: number[] = data.prices?.map((p: number[]) => p[1]) || [];
        setPoints(prices);
        if (prices.length >= 2) {
          setIsUp(prices[prices.length - 1] >= prices[0]);
        }
      } catch {
        setPoints([]);
      }
    };

    fetchSparkline();
  }, [coinId]);

  if (points.length < 2) {
    return <span style={{ width, height }} className="inline-flex items-center justify-center text-[10px] text-muted-foreground" aria-label="Price history unavailable">—</span>;
  }

  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 1;

  const pathPoints = points.map((p, i) => {
    const x = (i / (points.length - 1)) * width;
    const y = height - ((p - min) / range) * (height - 2) - 1;
    return `${x},${y}`;
  });

  const strokeColor = isUp ? 'hsl(var(--chart-2))' : 'hsl(var(--destructive))';

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="shrink-0">
      <polyline
        fill="none"
        stroke={strokeColor}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pathPoints.join(' ')}
      />
    </svg>
  );
};
