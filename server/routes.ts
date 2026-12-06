import type { Express } from "express";
import type { Server } from "http";
import { storage } from "./storage";
import { api, errorSchemas } from "@shared/routes";
import { z } from "zod";
import {
  setupAuth,
  registerAuthRoutes,
  isAuthenticated,
} from "./auth";
import { db } from "./db";
import { stocks } from "@shared/schema";
import { isQuantServiceHealthy, fetchBatchMetrics } from "./quant";

export async function registerRoutes(
  httpServer: Server,
  app: Express,
): Promise<Server> {
  // Auth setup
  await setupAuth(app);
  registerAuthRoutes(app);

  // Helper: vector math (8-metric: cagr, vol, skew, alpha, recovery, sharpe, sortino, maxDD)
  const UNIFORM_8 = [0.125, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125, 0.125];

  const calculateBehavioralVector = async (
    interactions: { stockId: number; liked: boolean }[],
  ) => {
    const likedStockIds = interactions.filter((i) => i.liked).map((i) => i.stockId);
    if (likedStockIds.length === 0) return UNIFORM_8;

    const allStocks = await storage.getAllStocks();
    const likedStocks = allStocks.filter((s) => likedStockIds.includes(s.id));

    let sums = [0, 0, 0, 0, 0, 0, 0, 0];
    for (const s of likedStocks) {
      sums[0] += s.normCagr;
      sums[1] += s.normVolatility;
      sums[2] += s.normSkewness;
      sums[3] += s.normAlpha;
      sums[4] += s.normRecovery;
      sums[5] += s.normSharpe ?? 0.5;
      sums[6] += s.normSortino ?? 0.5;
      sums[7] += s.normMaxDrawdown ?? 0.5;
    }

    let vector = sums.map((s) => s / likedStocks.length);
    const total = vector.reduce((a, b) => a + b, 0);
    return total > 0 ? vector.map((v) => v / total) : UNIFORM_8;
  };

  const calculatePreferenceVector = (goal: string) => {
    // Vector order: [cagr, vol, skew, alpha, recovery, sharpe, sortino, maxDD]
    let p = [...UNIFORM_8];
    if (goal === "Capital Preservation") {
      p = [0.1, 0.25, 0.1, 0.1, 0.1, 0.15, 0.1, 0.1];
    } else if (goal === "Wealth Growth") {
      p = [0.25, 0.1, 0.1, 0.2, 0.1, 0.15, 0.05, 0.05];
    } else if (goal === "Short-term") {
      p = [0.15, 0.15, 0.1, 0.15, 0.15, 0.15, 0.1, 0.05];
    }
    const total = p.reduce((a, b) => a + b, 0);
    return p.map((v) => v / total);
  };

  const combineVectors = (b: number[], p: number[], alpha = 0.5) => {
    return b.map((val, i) => val * alpha + p[i] * (1 - alpha));
  };

  app.get(api.stocks.random.path, async (req, res) => {
    const randomStocks = await storage.getRandomStocks(10);
    res.json(randomStocks);
  });

  app.get(api.profiles.list.path, isAuthenticated, async (req: any, res) => {
    const userId = req.user.claims.sub;
    const profiles = await storage.getUserProfiles(userId);
    res.json(profiles);
  });

  app.get(api.profiles.get.path, isAuthenticated, async (req: any, res) => {
    const profile = await storage.getProfile(Number(req.params.id));
    if (!profile) return res.status(404).json({ message: "Not found" });
    if (profile.userId !== req.user.claims.sub)
      return res.status(401).json({ message: "Unauthorized" });
    res.json(profile);
  });

  app.delete(
    api.profiles.delete.path,
    isAuthenticated,
    async (req: any, res) => {
      const profile = await storage.getProfile(Number(req.params.id));
      if (!profile) return res.status(404).json({ message: "Not found" });
      if (profile.userId !== req.user.claims.sub)
        return res.status(401).json({ message: "Unauthorized" });

      await storage.deleteProfile(Number(req.params.id));
      res.json({ success: true });
    },
  );

  app.post(
    api.behavioral.submit.path,
    isAuthenticated,
    async (req: any, res) => {
      try {
        const input = api.behavioral.submit.input.parse(req.body);
        const userId = req.user.claims.sub;

        const behavioralVector = await calculateBehavioralVector(
          input.interactions,
        );

        const profile = await storage.createProfile({
          userId,
          profileName: input.profileName,
          behavioralVector,
          isActive: true,
        });

        await storage.saveInteractions(
          input.interactions.map((i) => ({
            profileId: profile.id,
            stockId: i.stockId,
            liked: i.liked,
          })),
        );

        res.status(201).json(profile);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ message: err.errors[0].message });
        } else {
          res.status(500).json({ message: "Internal error" });
        }
      }
    },
  );

  app.post(
    api.preferences.submit.path,
    isAuthenticated,
    async (req: any, res) => {
      try {
        const input = api.preferences.submit.input.parse(req.body);
        const profile = await storage.getProfile(input.profileId);

        if (!profile) return res.status(404).json({ message: "Not found" });
        if (profile.userId !== req.user.claims.sub)
          return res.status(401).json({ message: "Unauthorized" });

        const preferenceVector = calculatePreferenceVector(
          input.investmentGoal,
        );
        const finalWeightVector = combineVectors(
          profile.behavioralVector || UNIFORM_8,
          preferenceVector,
        );

        const updated = await storage.updateProfilePreferences(
          input.profileId,
          input,
          preferenceVector,
          finalWeightVector,
        );

        res.json(updated);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ message: err.errors[0].message });
        }
      }
    },
  );

  app.post(
    api.recommend.generate.path,
    isAuthenticated,
    async (req: any, res) => {
      try {
        const input = api.recommend.generate.input.parse(req.body);
        const profile = await storage.getProfile(input.profileId);

        if (!profile) return res.status(404).json({ message: "Not found" });
        if (profile.userId !== req.user.claims.sub)
          return res.status(401).json({ message: "Unauthorized" });

        if (!profile.capital || !profile.finalWeightVector) {
          return res.status(400).json({ message: "Profile incomplete" });
        }

        const allStocks = await storage.getAllStocks();

        // Filter stocks by geography and sectors
        let filteredStocks = allStocks;
        if (
          profile.geography &&
          profile.geography !== "Global" &&
          profile.geography !== "All Markets"
        ) {
          filteredStocks = filteredStocks.filter(
            (s) => s.geography === profile.geography,
          );
        }
        if (profile.preferredSectors && profile.preferredSectors.length > 0) {
          filteredStocks = filteredStocks.filter((s) =>
            profile.preferredSectors!.includes(s.sector),
          );
        }

        if (filteredStocks.length === 0) {
          // Fallback to all if overly filtered
          filteredStocks = allStocks;
        }

        // Score stocks using 8-metric weighted vector
        const [w1, w2, w3, w4, w5, w6, w7, w8] = profile.finalWeightVector;
        const scoredStocks = filteredStocks
          .map((stock) => {
            const score =
              stock.normCagr * w1 +
              stock.normVolatility * w2 +
              stock.normSkewness * w3 +
              stock.normAlpha * w4 +
              stock.normRecovery * w5 +
              (stock.normSharpe ?? 0.5) * w6 +
              (stock.normSortino ?? 0.5) * w7 +
              (stock.normMaxDrawdown ?? 0.5) * w8;
            return { stock, score };
          })
          .sort((a, b) => b.score - a.score);

        const topStocks = scoredStocks.slice(
          0,
          input.mode === "single" ? 1 : 5,
        );
        const totalScore =
          topStocks.reduce((sum, item) => sum + item.score, 0) || 1;

        let totalInvested = 0;
        const allocations = topStocks.map((item) => {
          const allocationPercent =
            input.mode === "single" ? 1 : item.score / totalScore;
          const targetInvestment = profile.capital! * allocationPercent;
          const shares = Math.floor(targetInvestment / item.stock.price);
          const actualInvestment = shares * item.stock.price;
          totalInvested += actualInvestment;

          return {
            stock: item.stock,
            score: item.score,
            allocationPercent,
            investmentAmount: actualInvestment,
            shares,
          };
        });

        res.json({
          allocations,
          totalInvested,
          remainingCapital: profile.capital - totalInvested,
        });
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ message: err.errors[0].message });
        }
      }
    },
  );

  app.post(api.feedback.submit.path, isAuthenticated, async (req: any, res) => {
    try {
      const input = api.feedback.submit.input.parse(req.body);
      const profile = await storage.getProfile(input.profileId);

      if (!profile) return res.status(404).json({ message: "Not found" });
      if (profile.userId !== req.user.claims.sub) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // If user discards, delete the entire profile
      if (!input.confirmed) {
        await storage.deleteProfile(profile.id);
        return res.json({ success: true, deleted: true });
      }

      // Save portfolio if provided
      if (input.confirmed && input.portfolio) {
        await storage.saveConfirmedPortfolio(profile.id, input.portfolio);
      }

      // Optional feedback loop: slightly adjust dominant weights
      if (profile.finalWeightVector) {
        let vec = [...profile.finalWeightVector];
        const maxIdx = vec.indexOf(Math.max(...vec));

        if (input.confirmed) {
          vec[maxIdx] *= 1.05;
        } else {
          vec[maxIdx] *= 0.95;
        }

        const sum = vec.reduce((a, b) => a + b, 0) || 1;
        vec = vec.map((v) => v / sum);

        await storage.updateProfileWeights(profile.id, vec);
      }

      res.json({ success: true });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ message: err.errors[0].message });
      }
    }
  });

  // Populate stocks on startup: try quant service first, fall back to seed data
  populateStocks().catch(console.error);

  // Manual refresh endpoint — hits the quant service and updates the stocks table
  app.post("/api/admin/refresh-stocks", isAuthenticated, async (_req, res) => {
    try {
      const healthy = await isQuantServiceHealthy();
      if (!healthy) {
        return res.status(503).json({ message: "Quant service is not reachable." });
      }
      await loadStocksFromQuantService();
      const allStocks = await storage.getAllStocks();
      res.json({ success: true, stockCount: allStocks.length });
    } catch (err) {
      res.status(500).json({ message: "Failed to refresh stocks." });
    }
  });

  return httpServer;
}

// ─── Stock Population ─────────────────────────────────────────────────────────

// Static metadata: name, sector, geography, price (updated manually or via market data)
const STOCK_METADATA: Record<string, { name: string; sector: string; geography: string; price: number; apiTicker: string }> = {
  // ── US Tech ──────────────────────────────────────────────────────────────
  AAPL:      { name: "Apple Inc.",               sector: "Tech",       geography: "US",     price: 150,  apiTicker: "AAPL" },
  MSFT:      { name: "Microsoft Corp.",           sector: "Tech",       geography: "US",     price: 250,  apiTicker: "MSFT" },
  NVDA:      { name: "NVIDIA Corp.",              sector: "Tech",       geography: "US",     price: 800,  apiTicker: "NVDA" },
  GOOGL:     { name: "Alphabet Inc.",             sector: "Tech",       geography: "US",     price: 140,  apiTicker: "GOOGL" },
  AMZN:      { name: "Amazon.com Inc.",           sector: "Tech",       geography: "US",     price: 175,  apiTicker: "AMZN" },
  META:      { name: "Meta Platforms",            sector: "Tech",       geography: "US",     price: 500,  apiTicker: "META" },
  AVGO:      { name: "Broadcom Inc.",             sector: "Tech",       geography: "US",     price: 1300, apiTicker: "AVGO" },
  AMD:       { name: "Advanced Micro Devices",    sector: "Tech",       geography: "US",     price: 170,  apiTicker: "AMD" },
  ORCL:      { name: "Oracle Corp.",              sector: "Tech",       geography: "US",     price: 120,  apiTicker: "ORCL" },
  CRM:       { name: "Salesforce Inc.",           sector: "Tech",       geography: "US",     price: 280,  apiTicker: "CRM" },
  NFLX:      { name: "Netflix Inc.",              sector: "Tech",       geography: "US",     price: 600,  apiTicker: "NFLX" },
  ADBE:      { name: "Adobe Inc.",                sector: "Tech",       geography: "US",     price: 500,  apiTicker: "ADBE" },
  // ── US Finance ───────────────────────────────────────────────────────────
  JPM:       { name: "JPMorgan Chase",            sector: "Finance",    geography: "US",     price: 130,  apiTicker: "JPM" },
  V:         { name: "Visa Inc.",                 sector: "Finance",    geography: "US",     price: 220,  apiTicker: "V" },
  MA:        { name: "Mastercard Inc.",           sector: "Finance",    geography: "US",     price: 450,  apiTicker: "MA" },
  "BRK-B":   { name: "Berkshire Hathaway",        sector: "Finance",    geography: "US",     price: 400,  apiTicker: "BRK-B" },
  BAC:       { name: "Bank of America",           sector: "Finance",    geography: "US",     price: 35,   apiTicker: "BAC" },
  GS:        { name: "Goldman Sachs",             sector: "Finance",    geography: "US",     price: 480,  apiTicker: "GS" },
  BLK:       { name: "BlackRock Inc.",            sector: "Finance",    geography: "US",     price: 850,  apiTicker: "BLK" },
  // ── US Healthcare ────────────────────────────────────────────────────────
  JNJ:       { name: "Johnson & Johnson",         sector: "Health",     geography: "US",     price: 160,  apiTicker: "JNJ" },
  LLY:       { name: "Eli Lilly",                 sector: "Health",     geography: "US",     price: 750,  apiTicker: "LLY" },
  ABBV:      { name: "AbbVie Inc.",               sector: "Health",     geography: "US",     price: 175,  apiTicker: "ABBV" },
  UNH:       { name: "UnitedHealth Group",        sector: "Health",     geography: "US",     price: 490,  apiTicker: "UNH" },
  MRK:       { name: "Merck & Co.",               sector: "Health",     geography: "US",     price: 125,  apiTicker: "MRK" },
  // ── US Energy ────────────────────────────────────────────────────────────
  XOM:       { name: "Exxon Mobil",               sector: "Energy",     geography: "US",     price: 105,  apiTicker: "XOM" },
  CVX:       { name: "Chevron Corp.",             sector: "Energy",     geography: "US",     price: 155,  apiTicker: "CVX" },
  COP:       { name: "ConocoPhillips",            sector: "Energy",     geography: "US",     price: 115,  apiTicker: "COP" },
  // ── US Consumer ──────────────────────────────────────────────────────────
  PG:        { name: "Procter & Gamble",          sector: "Consumer",   geography: "US",     price: 140,  apiTicker: "PG" },
  PEP:       { name: "PepsiCo",                   sector: "Consumer",   geography: "US",     price: 170,  apiTicker: "PEP" },
  COST:      { name: "Costco Wholesale",          sector: "Consumer",   geography: "US",     price: 720,  apiTicker: "COST" },
  HD:        { name: "Home Depot",                sector: "Consumer",   geography: "US",     price: 350,  apiTicker: "HD" },
  WMT:       { name: "Walmart Inc.",              sector: "Consumer",   geography: "US",     price: 60,   apiTicker: "WMT" },
  MCD:       { name: "McDonald's Corp.",          sector: "Consumer",   geography: "US",     price: 290,  apiTicker: "MCD" },
  NKE:       { name: "Nike Inc.",                 sector: "Consumer",   geography: "US",     price: 95,   apiTicker: "NKE" },
  KO:        { name: "Coca-Cola Co.",             sector: "Consumer",   geography: "US",     price: 60,   apiTicker: "KO" },
  // ── US Industrial ────────────────────────────────────────────────────────
  TSLA:      { name: "Tesla Inc.",                sector: "Auto",       geography: "US",     price: 200,  apiTicker: "TSLA" },
  CAT:       { name: "Caterpillar Inc.",          sector: "Industrial", geography: "US",     price: 330,  apiTicker: "CAT" },
  HON:       { name: "Honeywell Intl.",           sector: "Industrial", geography: "US",     price: 200,  apiTicker: "HON" },
  GE:        { name: "GE Aerospace",              sector: "Industrial", geography: "US",     price: 170,  apiTicker: "GE" },
  // ── US Telecom ───────────────────────────────────────────────────────────
  TMUS:      { name: "T-Mobile US",               sector: "Telecom",    geography: "US",     price: 145,  apiTicker: "TMUS" },
  VZ:        { name: "Verizon Comms.",            sector: "Telecom",    geography: "US",     price: 40,   apiTicker: "VZ" },
  // ── Global ───────────────────────────────────────────────────────────────
  ASML:      { name: "ASML Holding",              sector: "Tech",       geography: "Global", price: 600,  apiTicker: "ASML" },
  NVO:       { name: "Novo Nordisk",              sector: "Health",     geography: "Global", price: 100,  apiTicker: "NVO" },
  SAP:       { name: "SAP SE",                    sector: "Tech",       geography: "Global", price: 220,  apiTicker: "SAP" },
  // ── India ────────────────────────────────────────────────────────────────
  "RELIANCE.NS":    { name: "Reliance Industries",        sector: "Energy",   geography: "India", price: 2900, apiTicker: "RELIANCE.NS" },
  "TCS.NS":         { name: "Tata Consultancy Services",  sector: "Tech",     geography: "India", price: 4100, apiTicker: "TCS.NS" },
  "HDFCBANK.NS":    { name: "HDFC Bank",                  sector: "Finance",  geography: "India", price: 1600, apiTicker: "HDFCBANK.NS" },
  "INFY.NS":        { name: "Infosys Ltd.",                sector: "Tech",     geography: "India", price: 1500, apiTicker: "INFY.NS" },
  "ICICIBANK.NS":   { name: "ICICI Bank",                 sector: "Finance",  geography: "India", price: 1100, apiTicker: "ICICIBANK.NS" },
  "HINDUNILVR.NS":  { name: "Hindustan Unilever",         sector: "Consumer", geography: "India", price: 2400, apiTicker: "HINDUNILVR.NS" },
  "ITC.NS":         { name: "ITC Ltd.",                   sector: "Consumer", geography: "India", price: 450,  apiTicker: "ITC.NS" },
  "SBIN.NS":        { name: "State Bank of India",        sector: "Finance",  geography: "India", price: 800,  apiTicker: "SBIN.NS" },
  "BHARTIARTL.NS":  { name: "Bharti Airtel",              sector: "Telecom",  geography: "India", price: 1600, apiTicker: "BHARTIARTL.NS" },
  "WIPRO.NS":       { name: "Wipro Ltd.",                 sector: "Tech",     geography: "India", price: 550,  apiTicker: "WIPRO.NS" },
  "KOTAKBANK.NS":   { name: "Kotak Mahindra Bank",        sector: "Finance",  geography: "India", price: 1800, apiTicker: "KOTAKBANK.NS" },
  "AXISBANK.NS":    { name: "Axis Bank",                  sector: "Finance",  geography: "India", price: 1100, apiTicker: "AXISBANK.NS" },
  "BAJFINANCE.NS":  { name: "Bajaj Finance",              sector: "Finance",  geography: "India", price: 7000, apiTicker: "BAJFINANCE.NS" },
  "HCLTECH.NS":     { name: "HCL Technologies",           sector: "Tech",     geography: "India", price: 1600, apiTicker: "HCLTECH.NS" },
  "SUNPHARMA.NS":   { name: "Sun Pharmaceutical",         sector: "Health",   geography: "India", price: 1700, apiTicker: "SUNPHARMA.NS" },
  "MARUTI.NS":      { name: "Maruti Suzuki",              sector: "Auto",     geography: "India", price: 10000, apiTicker: "MARUTI.NS" },
  "TITAN.NS":       { name: "Titan Company",              sector: "Consumer", geography: "India", price: 3200, apiTicker: "TITAN.NS" },
  "ASIANPAINT.NS":  { name: "Asian Paints",               sector: "Consumer", geography: "India", price: 2800, apiTicker: "ASIANPAINT.NS" },
  "LTIM.NS":        { name: "LTIMindtree",                sector: "Tech",     geography: "India", price: 5500, apiTicker: "LTIM.NS" },
  "DRREDDY.NS":     { name: "Dr. Reddy's Labs",           sector: "Health",   geography: "India", price: 1200, apiTicker: "DRREDDY.NS" },
};

async function loadStocksFromQuantService(): Promise<void> {
  console.log("[quant] Fetching live metrics from Quant API...");
  const tickers = Object.values(STOCK_METADATA).map((m) => m.apiTicker);
  const metricsArray = await fetchBatchMetrics(tickers);

  if (metricsArray.length === 0) {
    console.warn("[quant] No metrics returned — skipping refresh.");
    return;
  }

  const metricsMap = new Map(metricsArray.map((m) => [m.ticker, m]));

  const rows = Object.entries(STOCK_METADATA).map(([key, meta]) => {
    const m = metricsMap.get(meta.apiTicker);
    return {
      ticker: key,
      name: meta.name,
      sector: meta.sector,
      geography: meta.geography,
      price: meta.price,
      cagr: m?.cagr ?? 0,
      volatility: m?.volatility ?? 0.3,
      skewness: m?.skewness ?? 0,
      alpha: m?.alpha ?? 0,
      recoveryTime: m?.recoveryTime ?? 365,
      normCagr: m?.normCagr ?? 0.5,
      normVolatility: m?.normVolatility ?? 0.5,
      normSkewness: m?.normSkewness ?? 0.5,
      normAlpha: m?.normAlpha ?? 0.5,
      normRecovery: m?.normRecoveryTime ?? 0.5,
      sharpeRatio: m?.sharpeRatio ?? 0,
      sortinoRatio: m?.sortinoRatio ?? 0,
      maxDrawdown: m?.maxDrawdown ?? -0.3,
      normSharpe: m?.normSharpe ?? 0.5,
      normSortino: m?.normSortino ?? 0.5,
      normMaxDrawdown: m?.normMaxDrawdown ?? 0.5,
    };
  });

  await db.delete(stocks);
  await db.insert(stocks).values(rows);
  console.log(`[quant] Stocks table refreshed with ${rows.length} stocks.`);
}

async function populateStocks(): Promise<void> {
  try {
    const existing = await storage.getAllStocks();
    if (existing.length > 0) return; // already populated

    const healthy = await isQuantServiceHealthy();
    if (healthy) {
      await loadStocksFromQuantService();
      return;
    }

    console.warn("[quant] Quant service unreachable — falling back to static seed data.");
    await seedDatabase();
  } catch (err) {
    console.error("[quant] populateStocks failed:", err);
    await seedDatabase().catch(console.error);
  }
}

async function seedDatabase() {
  try {
    const allStocks = await storage.getAllStocks();
    if (allStocks.length === 0) {
      const seedStocks = [
        {
          ticker: "AAPL",
          name: "Apple Inc.",
          sector: "Tech",
          geography: "US",
          price: 150.0,
          cagr: 0.25,
          volatility: 0.15,
          skewness: -0.1,
          alpha: 0.05,
          recoveryTime: 30,
          normCagr: 0.8,
          normVolatility: 0.6,
          normSkewness: 0.5,
          normAlpha: 0.7,
          normRecovery: 0.9,
          sharpeRatio: 1.5,
          sortinoRatio: 2.0,
          maxDrawdown: -0.25,
          normSharpe: 0.8,
          normSortino: 0.8,
          normMaxDrawdown: 0.75,
        },
        {
          ticker: "MSFT",
          name: "Microsoft Corp.",
          sector: "Tech",
          geography: "US",
          price: 250.0,
          cagr: 0.22,
          volatility: 0.14,
          skewness: -0.05,
          alpha: 0.04,
          recoveryTime: 35,
          normCagr: 0.75,
          normVolatility: 0.65,
          normSkewness: 0.55,
          normAlpha: 0.6,
          normRecovery: 0.85,
        },
        {
          ticker: "JNJ",
          name: "Johnson & Johnson",
          sector: "Health",
          geography: "US",
          price: 160.0,
          cagr: 0.1,
          volatility: 0.1,
          skewness: 0.0,
          alpha: 0.02,
          recoveryTime: 20,
          normCagr: 0.4,
          normVolatility: 0.8,
          normSkewness: 0.6,
          normAlpha: 0.4,
          normRecovery: 0.95,
        },
        {
          ticker: "JPM",
          name: "JPMorgan Chase",
          sector: "Finance",
          geography: "US",
          price: 130.0,
          cagr: 0.12,
          volatility: 0.18,
          skewness: -0.2,
          alpha: 0.03,
          recoveryTime: 50,
          normCagr: 0.5,
          normVolatility: 0.5,
          normSkewness: 0.4,
          normAlpha: 0.5,
          normRecovery: 0.7,
        },
        {
          ticker: "XOM",
          name: "Exxon Mobil",
          sector: "Energy",
          geography: "US",
          price: 105.0,
          cagr: 0.08,
          volatility: 0.25,
          skewness: -0.3,
          alpha: 0.01,
          recoveryTime: 90,
          normCagr: 0.3,
          normVolatility: 0.3,
          normSkewness: 0.3,
          normAlpha: 0.2,
          normRecovery: 0.4,
        },
        {
          ticker: "TSLA",
          name: "Tesla Inc.",
          sector: "Auto",
          geography: "US",
          price: 200.0,
          cagr: 0.4,
          volatility: 0.5,
          skewness: 0.2,
          alpha: 0.1,
          recoveryTime: 80,
          normCagr: 0.95,
          normVolatility: 0.1,
          normSkewness: 0.8,
          normAlpha: 0.9,
          normRecovery: 0.5,
        },
        {
          ticker: "PG",
          name: "Procter & Gamble",
          sector: "Consumer",
          geography: "US",
          price: 140.0,
          cagr: 0.09,
          volatility: 0.11,
          skewness: 0.05,
          alpha: 0.02,
          recoveryTime: 25,
          normCagr: 0.35,
          normVolatility: 0.75,
          normSkewness: 0.65,
          normAlpha: 0.4,
          normRecovery: 0.9,
        },
        {
          ticker: "V",
          name: "Visa Inc.",
          sector: "Finance",
          geography: "US",
          price: 220.0,
          cagr: 0.18,
          volatility: 0.16,
          skewness: -0.15,
          alpha: 0.04,
          recoveryTime: 40,
          normCagr: 0.65,
          normVolatility: 0.55,
          normSkewness: 0.45,
          normAlpha: 0.6,
          normRecovery: 0.8,
        },
        {
          ticker: "ASML",
          name: "ASML Holding",
          sector: "Tech",
          geography: "Global",
          price: 600.0,
          cagr: 0.3,
          volatility: 0.28,
          skewness: -0.05,
          alpha: 0.07,
          recoveryTime: 45,
          normCagr: 0.85,
          normVolatility: 0.4,
          normSkewness: 0.55,
          normAlpha: 0.8,
          normRecovery: 0.75,
        },
        {
          ticker: "NVO",
          name: "Novo Nordisk",
          sector: "Health",
          geography: "Global",
          price: 100.0,
          cagr: 0.35,
          volatility: 0.22,
          skewness: 0.1,
          alpha: 0.08,
          recoveryTime: 35,
          normCagr: 0.9,
          normVolatility: 0.45,
          normSkewness: 0.7,
          normAlpha: 0.85,
          normRecovery: 0.85,
        },
        {
          ticker: "TMUS",
          name: "T-Mobile US",
          sector: "Telecom",
          geography: "US",
          price: 145.0,
          cagr: 0.15,
          volatility: 0.2,
          skewness: -0.05,
          alpha: 0.03,
          recoveryTime: 55,
          normCagr: 0.55,
          normVolatility: 0.45,
          normSkewness: 0.55,
          normAlpha: 0.5,
          normRecovery: 0.65,
        },
        {
          ticker: "PEP",
          name: "PepsiCo",
          sector: "Consumer",
          geography: "US",
          price: 170.0,
          cagr: 0.08,
          volatility: 0.12,
          skewness: 0.02,
          alpha: 0.01,
          recoveryTime: 22,
          normCagr: 0.3,
          normVolatility: 0.7,
          normSkewness: 0.6,
          normAlpha: 0.3,
          normRecovery: 0.92,
        },
        {
          ticker: "NVDA",
          name: "NVIDIA Corp.",
          sector: "Tech",
          geography: "US",
          price: 800.0,
          cagr: 0.5,
          volatility: 0.35,
          skewness: 0.15,
          alpha: 0.12,
          recoveryTime: 40,
          normCagr: 0.98,
          normVolatility: 0.25,
          normSkewness: 0.75,
          normAlpha: 0.95,
          normRecovery: 0.8,
        },
        {
          ticker: "GOOGL",
          name: "Alphabet Inc.",
          sector: "Tech",
          geography: "US",
          price: 140.0,
          cagr: 0.2,
          volatility: 0.18,
          skewness: -0.05,
          alpha: 0.04,
          recoveryTime: 30,
          normCagr: 0.7,
          normVolatility: 0.5,
          normSkewness: 0.55,
          normAlpha: 0.6,
          normRecovery: 0.9,
        },
        {
          ticker: "AMZN",
          name: "Amazon.com Inc.",
          sector: "Tech",
          geography: "US",
          price: 175.0,
          cagr: 0.24,
          volatility: 0.22,
          skewness: -0.1,
          alpha: 0.06,
          recoveryTime: 45,
          normCagr: 0.8,
          normVolatility: 0.45,
          normSkewness: 0.5,
          normAlpha: 0.75,
          normRecovery: 0.75,
        },
        {
          ticker: "META",
          name: "Meta Platforms",
          sector: "Tech",
          geography: "US",
          price: 500.0,
          cagr: 0.28,
          volatility: 0.3,
          skewness: 0.0,
          alpha: 0.08,
          recoveryTime: 50,
          normCagr: 0.85,
          normVolatility: 0.35,
          normSkewness: 0.6,
          normAlpha: 0.85,
          normRecovery: 0.7,
        },
        {
          ticker: "BRK.B",
          name: "Berkshire Hathaway",
          sector: "Finance",
          geography: "US",
          price: 400.0,
          cagr: 0.15,
          volatility: 0.12,
          skewness: 0.05,
          alpha: 0.03,
          recoveryTime: 25,
          normCagr: 0.55,
          normVolatility: 0.75,
          normSkewness: 0.65,
          normAlpha: 0.5,
          normRecovery: 0.92,
        },
        {
          ticker: "LLY",
          name: "Eli Lilly",
          sector: "Health",
          geography: "US",
          price: 750.0,
          cagr: 0.32,
          volatility: 0.2,
          skewness: 0.1,
          alpha: 0.09,
          recoveryTime: 30,
          normCagr: 0.9,
          normVolatility: 0.5,
          normSkewness: 0.7,
          normAlpha: 0.9,
          normRecovery: 0.9,
        },
        {
          ticker: "AVGO",
          name: "Broadcom Inc.",
          sector: "Tech",
          geography: "US",
          price: 1300.0,
          cagr: 0.26,
          volatility: 0.24,
          skewness: -0.05,
          alpha: 0.07,
          recoveryTime: 40,
          normCagr: 0.82,
          normVolatility: 0.45,
          normSkewness: 0.55,
          normAlpha: 0.8,
          normRecovery: 0.8,
        },
        {
          ticker: "COST",
          name: "Costco Wholesale",
          sector: "Consumer",
          geography: "US",
          price: 720.0,
          cagr: 0.18,
          volatility: 0.14,
          skewness: 0.0,
          alpha: 0.04,
          recoveryTime: 20,
          normCagr: 0.65,
          normVolatility: 0.7,
          normSkewness: 0.6,
          normAlpha: 0.6,
          normRecovery: 0.95,
        },
        {
          ticker: "MA",
          name: "Mastercard Inc.",
          sector: "Finance",
          geography: "US",
          price: 450.0,
          cagr: 0.17,
          volatility: 0.16,
          skewness: -0.05,
          alpha: 0.04,
          recoveryTime: 30,
          normCagr: 0.62,
          normVolatility: 0.65,
          normSkewness: 0.55,
          normAlpha: 0.6,
          normRecovery: 0.9,
        },
        {
          ticker: "HD",
          name: "Home Depot",
          sector: "Consumer",
          geography: "US",
          price: 350.0,
          cagr: 0.14,
          volatility: 0.18,
          skewness: -0.1,
          alpha: 0.03,
          recoveryTime: 35,
          normCagr: 0.52,
          normVolatility: 0.6,
          normSkewness: 0.5,
          normAlpha: 0.5,
          normRecovery: 0.85,
        },
        {
          ticker: "ABBV",
          name: "AbbVie Inc.",
          sector: "Health",
          geography: "US",
          price: 175.0,
          cagr: 0.16,
          volatility: 0.15,
          skewness: -0.05,
          alpha: 0.04,
          recoveryTime: 25,
          normCagr: 0.58,
          normVolatility: 0.68,
          normSkewness: 0.55,
          normAlpha: 0.6,
          normRecovery: 0.9,
        },
        {
          ticker: "CVX",
          name: "Chevron Corp.",
          sector: "Energy",
          geography: "US",
          price: 155.0,
          cagr: 0.09,
          volatility: 0.22,
          skewness: -0.25,
          alpha: 0.01,
          recoveryTime: 80,
          normCagr: 0.35,
          normVolatility: 0.4,
          normSkewness: 0.35,
          normAlpha: 0.2,
          normRecovery: 0.5,
        },
        {
          ticker: "RELIANCE",
          name: "Reliance Industries",
          sector: "Energy",
          geography: "India",
          price: 2900.0,
          cagr: 0.18,
          volatility: 0.22,
          skewness: -0.1,
          alpha: 0.04,
          recoveryTime: 45,
          normCagr: 0.65,
          normVolatility: 0.45,
          normSkewness: 0.5,
          normAlpha: 0.6,
          normRecovery: 0.75,
        },
        {
          ticker: "TCS",
          name: "Tata Consultancy Services",
          sector: "Tech",
          geography: "India",
          price: 4100.0,
          cagr: 0.15,
          volatility: 0.18,
          skewness: 0.0,
          alpha: 0.03,
          recoveryTime: 30,
          normCagr: 0.55,
          normVolatility: 0.6,
          normSkewness: 0.6,
          normAlpha: 0.5,
          normRecovery: 0.9,
        },
        {
          ticker: "HDFCBANK",
          name: "HDFC Bank",
          sector: "Finance",
          geography: "India",
          price: 1600.0,
          cagr: 0.16,
          volatility: 0.2,
          skewness: -0.05,
          alpha: 0.04,
          recoveryTime: 40,
          normCagr: 0.6,
          normVolatility: 0.55,
          normSkewness: 0.55,
          normAlpha: 0.6,
          normRecovery: 0.8,
        },
        {
          ticker: "INFY",
          name: "Infosys Ltd.",
          sector: "Tech",
          geography: "India",
          price: 1500.0,
          cagr: 0.14,
          volatility: 0.24,
          skewness: -0.1,
          alpha: 0.03,
          recoveryTime: 50,
          normCagr: 0.5,
          normVolatility: 0.4,
          normSkewness: 0.5,
          normAlpha: 0.5,
          normRecovery: 0.7,
        },
        {
          ticker: "ICICIBANK",
          name: "ICICI Bank",
          sector: "Finance",
          geography: "India",
          price: 1100.0,
          cagr: 0.2,
          volatility: 0.22,
          skewness: 0.05,
          alpha: 0.05,
          recoveryTime: 35,
          normCagr: 0.7,
          normVolatility: 0.5,
          normSkewness: 0.65,
          normAlpha: 0.7,
          normRecovery: 0.85,
        },
      ];
      // Add default new-metric fields to any seed stock that doesn't have them
      const seedWithDefaults = seedStocks.map((s: any) => ({
        sharpeRatio: 0,
        sortinoRatio: 0,
        maxDrawdown: -0.3,
        normSharpe: 0.5,
        normSortino: 0.5,
        normMaxDrawdown: 0.5,
        ...s,
      }));
      await db.insert(stocks).values(seedWithDefaults);
    }
  } catch (err) {
    console.error("Failed to seed database:", err);
  }
}
