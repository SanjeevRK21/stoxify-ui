const QUANT_API = process.env.QUANT_API_URL || "https://quant-metrics-api.onrender.com";
const START_DATE = "2020-01-01";

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export interface RawMetrics {
  ticker: string;
  cagr: number;
  volatility: number;
  skewness: number;
  alpha: number;
  recoveryTime: number;
  sharpeRatio: number;
  sortinoRatio: number;
  maxDrawdown: number;
}

export interface NormalizedMetrics extends RawMetrics {
  normCagr: number;
  normVolatility: number;
  normSkewness: number;
  normAlpha: number;
  normRecoveryTime: number;
  normSharpe: number;
  normSortino: number;
  normMaxDrawdown: number;
}

async function fetchTickerMetrics(ticker: string): Promise<RawMetrics | null> {
  try {
    const params = new URLSearchParams({
      start_date: START_DATE,
      end_date: today(),
      categories: "growth,risk,risk_adjusted,tail_risk,market,stability",
    });
    const res = await fetch(`${QUANT_API}/metrics/${ticker}?${params}`);
    if (!res.ok) return null;
    const data = await res.json() as any;
    const m = data.metrics;
    if (!m) return null;

    return {
      ticker,
      cagr: m.growth?.cagr ?? 0,
      volatility: m.risk?.annualized_volatility ?? 0.3,
      skewness: m.tail_risk?.skewness ?? 0,
      alpha: m.market_sensitivity?.alpha_annual ?? 0,
      recoveryTime: m.stability?.recovery_time_days === -1 ? 999 : (m.stability?.recovery_time_days ?? 365),
      sharpeRatio: m.risk_adjusted?.sharpe_ratio ?? 0,
      sortinoRatio: m.risk_adjusted?.sortino_ratio ?? 0,
      maxDrawdown: m.risk?.max_drawdown ?? -0.3,
    };
  } catch {
    return null;
  }
}

function minMaxNormalize(values: number[], invert = false): number[] {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return values.map(() => 0.5);
  return values.map((v) => {
    const norm = (v - min) / (max - min);
    return invert ? 1 - norm : norm;
  });
}

export async function fetchBatchMetrics(tickers: string[]): Promise<NormalizedMetrics[]> {
  const BATCH_SIZE = 10;
  const raw: RawMetrics[] = [];

  for (let i = 0; i < tickers.length; i += BATCH_SIZE) {
    const batch = tickers.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(batch.map(fetchTickerMetrics));
    results.forEach((r) => { if (r) raw.push(r); });
    if (i + BATCH_SIZE < tickers.length) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  if (raw.length === 0) return [];

  const normCagr     = minMaxNormalize(raw.map((r) => r.cagr));
  const normVol      = minMaxNormalize(raw.map((r) => r.volatility), true);
  const normSkew     = minMaxNormalize(raw.map((r) => r.skewness));
  const normAlpha    = minMaxNormalize(raw.map((r) => r.alpha));
  const normRecovery = minMaxNormalize(raw.map((r) => r.recoveryTime), true);
  const normSharpe   = minMaxNormalize(raw.map((r) => r.sharpeRatio));
  const normSortino  = minMaxNormalize(raw.map((r) => r.sortinoRatio));
  const normMaxDD    = minMaxNormalize(raw.map((r) => r.maxDrawdown), true);

  return raw.map((r, i) => ({
    ...r,
    normCagr: normCagr[i],
    normVolatility: normVol[i],
    normSkewness: normSkew[i],
    normAlpha: normAlpha[i],
    normRecoveryTime: normRecovery[i],
    normSharpe: normSharpe[i],
    normSortino: normSortino[i],
    normMaxDrawdown: normMaxDD[i],
  }));
}

export async function isQuantServiceHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`${QUANT_API}/`);
    return res.ok;
  } catch {
    return false;
  }
}
