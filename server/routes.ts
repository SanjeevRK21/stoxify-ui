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
import { stocks, behavioralInteractions } from "@shared/schema";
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
      console.error("[refresh-stocks] Error:", err);
      res.status(500).json({ message: "Failed to refresh stocks.", error: String(err) });
    }
  });

  // Force seed endpoint — bypasses quant API, seeds directly from static CSV data
  app.post("/api/admin/seed-stocks", isAuthenticated, async (_req, res) => {
    try {
      await db.delete(behavioralInteractions);
      await db.delete(stocks);
      await seedDatabase();
      const allStocks = await storage.getAllStocks();
      res.json({ success: true, stockCount: allStocks.length });
    } catch (err) {
      console.error("[seed-stocks] Error:", err);
      res.status(500).json({ message: "Failed to seed stocks.", error: String(err) });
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
  // ── US Additional ─────────────────────────────────────────────────────────
  INTC:      { name: "Intel Corp.",                        sector: "Tech",        geography: "US",       price: 45.87,   apiTicker: "INTC" },
  CSCO:      { name: "Cisco Systems",                      sector: "Tech",        geography: "US",       price: 78.56,   apiTicker: "CSCO" },
  PFE:       { name: "Pfizer Inc.",                        sector: "Health",      geography: "US",       price: 26.97,   apiTicker: "PFE" },
  // ── Global Additional ─────────────────────────────────────────────────────
  TSM:       { name: "Taiwan Semiconductor Manufacturing", sector: "Tech",        geography: "Global",   price: 338.31,  apiTicker: "TSM" },
  NOK:       { name: "Nokia Corp.",                        sector: "Tech",        geography: "Global",   price: 8.24,    apiTicker: "NOK" },
  SONY:      { name: "Sony Group Corp.",                   sector: "Tech",        geography: "Global",   price: 21.65,   apiTicker: "SONY" },
  UBS:       { name: "UBS Group AG",                       sector: "Finance",     geography: "Global",   price: 36.80,   apiTicker: "UBS" },
  BNP:       { name: "BNP Paribas",                        sector: "Finance",     geography: "Global",   price: 97.35,   apiTicker: "BNP" },
  SAN:       { name: "Banco Santander SA",                 sector: "Finance",     geography: "Global",   price: 10.77,   apiTicker: "SAN" },
  HSBC:      { name: "HSBC Holdings Plc",                  sector: "Finance",     geography: "Global",   price: 15.00,   apiTicker: "HSBC" },
  ULVR:      { name: "Unilever Plc",                       sector: "Consumer",    geography: "Global",   price: 63.99,   apiTicker: "ULVR" },
  SMFG:      { name: "Sumitomo Mitsui Financial Group",    sector: "Finance",     geography: "Global",   price: 19.10,   apiTicker: "SMFG" },
  RY:        { name: "Royal Bank of Canada",               sector: "Finance",     geography: "Global",   price: 160.36,  apiTicker: "RY" },
  LOR:       { name: "L'Oréal SA",                         sector: "Consumer",    geography: "Global",   price: 404.36,  apiTicker: "LOR" },
  SIE:       { name: "Siemens AG",                         sector: "Industrials", geography: "Global",   price: 252.29,  apiTicker: "SIE" },
  SHEL:      { name: "Shell Plc",                          sector: "Energy",      geography: "Global",   price: 89.43,   apiTicker: "SHEL" },
  BP:        { name: "BP Plc",                             sector: "Energy",      geography: "Global",   price: 7.13,    apiTicker: "BP" },
  BHP:       { name: "BHP Group Ltd",                      sector: "Industrials", geography: "Global",   price: 34.81,   apiTicker: "BHP" },
  NESN:      { name: "Nestlé SA",                          sector: "Consumer",    geography: "Global",   price: 101.60,  apiTicker: "NESN" },
  NVS:       { name: "Novartis AG",                        sector: "Health",      geography: "Global",   price: 153.44,  apiTicker: "NVS" },
  TAK:       { name: "Takeda Pharmaceutical Co.",          sector: "Health",      geography: "Global",   price: 17.77,   apiTicker: "TAK" },
  RHHBY:     { name: "Roche Holding AG",                   sector: "Health",      geography: "Global",   price: 50.12,   apiTicker: "RHHBY" },
  RIO:       { name: "Rio Tinto Group",                    sector: "Industrials", geography: "Global",   price: 87.83,   apiTicker: "RIO" },
  SNY:       { name: "Sanofi SA",                          sector: "Health",      geography: "Global",   price: 43.60,   apiTicker: "SNY" },
  AZN:       { name: "AstraZeneca Plc",                    sector: "Health",      geography: "Global",   price: 189.90,  apiTicker: "AZN" },
  // ── India Additional ──────────────────────────────────────────────────────
  ULTRACEMCO: { name: "UltraTech Cement Ltd",              sector: "Industrials", geography: "India",    price: 116.65,  apiTicker: "ULTRACEMCO.NS" },
  LT:         { name: "Larsen & Toubro Ltd",               sector: "Industrials", geography: "India",    price: 42.12,   apiTicker: "LT.NS" },
  "M&M":      { name: "Mahindra & Mahindra Ltd",           sector: "Auto",        geography: "India",    price: 33.48,   apiTicker: "M&M.NS" },
  POWERGRID:  { name: "Power Grid Corporation of India",   sector: "Energy",      geography: "India",    price: 3.25,    apiTicker: "POWERGRID.NS" },
  NTPC:       { name: "NTPC Ltd",                          sector: "Energy",      geography: "India",    price: 4.15,    apiTicker: "NTPC.NS" },
  HDFCLIFE:   { name: "HDFC Life Insurance Ltd",           sector: "Finance",     geography: "India",    price: 6.76,    apiTicker: "HDFCLIFE.NS" },
  DABUR:      { name: "Dabur India Ltd",                   sector: "Consumer",    geography: "India",    price: 4.90,    apiTicker: "DABUR.NS" },
  BRITANNIA:  { name: "Britannia Industries Ltd",          sector: "Consumer",    geography: "India",    price: 62.74,   apiTicker: "BRITANNIA.NS" },
  INDUSINDBK: { name: "IndusInd Bank Ltd",                 sector: "Finance",     geography: "India",    price: 8.81,    apiTicker: "INDUSINDBK.NS" },
  SBILIFE:    { name: "SBI Life Insurance Ltd",            sector: "Finance",     geography: "India",    price: 20.56,   apiTicker: "SBILIFE.NS" },
  VIMTALABS:  { name: "Vimta Labs",                        sector: "Industrials", geography: "India",    price: 4.51,    apiTicker: "VIMTALABS.NS" },
  TECHM:      { name: "Tech Mahindra Ltd",                 sector: "Tech",        geography: "India",    price: 14.58,   apiTicker: "TECHM.NS" },
  HINDALCO:   { name: "Hindalco Industries Ltd",           sector: "Industrials", geography: "India",    price: 9.83,    apiTicker: "HINDALCO.NS" },
  IRB:        { name: "IRB Infrastructure",                sector: "Industrials", geography: "India",    price: 0.44,    apiTicker: "IRB.NS" },
  KNRCON:     { name: "KNR Constructions",                 sector: "Industrials", geography: "India",    price: 1.34,    apiTicker: "KNRCON.NS" },
  GMRAIRPORT: { name: "GMR Airports",                      sector: "Industrials", geography: "India",    price: 0.96,    apiTicker: "GMRAIRPORT.NS" },
  SHILCTECH:  { name: "Shilchar Technologies Ltd",         sector: "Energy",      geography: "India",    price: 39.96,   apiTicker: "SHILCTECH.NS" },
  // ── Emerging ──────────────────────────────────────────────────────────────
  ADANIENT:   { name: "Adani Enterprises",                 sector: "Industrials", geography: "Emerging", price: 21.18,   apiTicker: "ADANIENT.NS" },
  ADANIGREEN: { name: "Adani Green Energy",                sector: "Energy",      geography: "Emerging", price: 9.33,    apiTicker: "ADANIGREEN.NS" },
  ETERNAL:    { name: "Zomato Ltd",                        sector: "Consumer",    geography: "Emerging", price: 2.33,    apiTicker: "ETERNAL.NS" },
  PAYTM:      { name: "One97 Communications (Paytm)",      sector: "Finance",     geography: "Emerging", price: 10.56,   apiTicker: "PAYTM.NS" },
  ADANIPOWER: { name: "Adani Power",                       sector: "Energy",      geography: "Emerging", price: 1.59,    apiTicker: "ADANIPOWER.NS" },
  ADANIPORTS: { name: "Adani Ports & SEZ",                 sector: "Industrials", geography: "Emerging", price: 14.78,   apiTicker: "ADANIPORTS.NS" },
  NYKAA:      { name: "FSN E-Commerce Ventures",           sector: "Consumer",    geography: "Emerging", price: 2.57,    apiTicker: "NYKAA.NS" },
  NAUKRI:     { name: "Info Edge India",                   sector: "Tech",        geography: "Emerging", price: 10.27,   apiTicker: "NAUKRI.NS" },
  LTTS:       { name: "L&T Technology Services",           sector: "Tech",        geography: "Emerging", price: 37.50,   apiTicker: "LTTS.NS" },
  IRCTC:      { name: "Indian Railway Catering & Tourism", sector: "Consumer",    geography: "Emerging", price: 5.70,    apiTicker: "IRCTC.NS" },
  TRENT:      { name: "Trent Ltd",                         sector: "Consumer",    geography: "Emerging", price: 37.82,   apiTicker: "TRENT.NS" },
  PIIND:      { name: "PI Industries",                     sector: "Industrials", geography: "Emerging", price: 31.34,   apiTicker: "PIIND.NS" },
  BALRAMCHIN: { name: "Balrampur Chini Mills",             sector: "Consumer",    geography: "Emerging", price: 5.26,    apiTicker: "BALRAMCHIN.NS" },
  AARTIIND:   { name: "Aarti Industries",                  sector: "Industrials", geography: "Emerging", price: 4.54,    apiTicker: "AARTIIND.NS" },
  COFORGE:    { name: "Coforge Ltd",                       sector: "Tech",        geography: "Emerging", price: 11.80,   apiTicker: "COFORGE.NS" },
  TATACOMM:   { name: "Tata Communications",               sector: "Tech",        geography: "Emerging", price: 15.15,   apiTicker: "TATACOMM.NS" },
  DMART:      { name: "Avenue Supermarts",                 sector: "Consumer",    geography: "Emerging", price: 41.30,   apiTicker: "DMART.NS" },
  POLICYBZR:  { name: "PB Fintech (PolicyBazaar)",         sector: "Finance",     geography: "Emerging", price: 15.58,   apiTicker: "POLICYBZR.NS" },
  PERSISTENT: { name: "Persistent Systems",                sector: "Tech",        geography: "Emerging", price: 50.10,   apiTicker: "PERSISTENT.NS" },
  DEEPAKNTR:  { name: "Deepak Nitrite",                    sector: "Industrials", geography: "Emerging", price: 15.61,   apiTicker: "DEEPAKNTR.NS" },
  VBL:        { name: "Varun Beverages",                   sector: "Consumer",    geography: "Emerging", price: 4.34,    apiTicker: "VBL.NS" },
  BABA:       { name: "Alibaba Group",                     sector: "Consumer",    geography: "Emerging", price: 135.21,  apiTicker: "BABA" },
  LI:         { name: "Li Auto",                           sector: "Auto",        geography: "Emerging", price: 17.33,   apiTicker: "LI" },
  TCEHY:      { name: "Tencent Holdings",                  sector: "Tech",        geography: "Emerging", price: 69.94,   apiTicker: "TCEHY" },
  ADYEY:      { name: "Adyen NV",                          sector: "Finance",     geography: "Emerging", price: 10.34,   apiTicker: "ADYEY" },
  KEI:        { name: "KEI Industries",                    sector: "Industrials", geography: "Emerging", price: 44.20,   apiTicker: "KEI.NS" },
  POLYCAB:    { name: "Polycab India",                     sector: "Industrials", geography: "Emerging", price: 77.77,   apiTicker: "POLYCAB.NS" },
  PAGEIND:    { name: "Page Industries",                   sector: "Consumer",    geography: "Emerging", price: 326.62,  apiTicker: "PAGEIND.NS" },
  SHOP:       { name: "Shopify Inc",                       sector: "Consumer",    geography: "Emerging", price: 122.96,  apiTicker: "SHOP" },
  MELI:       { name: "MercadoLibre Inc",                  sector: "Consumer",    geography: "Emerging", price: 1670.00, apiTicker: "MELI" },
  "2454":     { name: "MediaTek",                          sector: "Tech",        geography: "Emerging", price: 53.43,   apiTicker: "2454" },
  RIVN:       { name: "Rivian Automotive",                 sector: "Auto",        geography: "Emerging", price: 14.86,   apiTicker: "RIVN" },
  ENPH:       { name: "Enphase Energy",                    sector: "Energy",      geography: "Emerging", price: 44.07,   apiTicker: "ENPH" },
  BYDDF:      { name: "BYD Co Ltd",                        sector: "Auto",        geography: "Emerging", price: 12.36,   apiTicker: "BYDDF" },
  ITUB:       { name: "Itaú Unibanco",                     sector: "Finance",     geography: "Emerging", price: 7.98,    apiTicker: "ITUB" },
  STNE:       { name: "StoneCo Ltd",                       sector: "Finance",     geography: "Emerging", price: 13.81,   apiTicker: "STNE" },
  BNTX:       { name: "BioNTech SE",                       sector: "Tech",        geography: "Emerging", price: 91.19,   apiTicker: "BNTX" },
  ILMN:       { name: "Illumina Inc",                      sector: "Tech",        geography: "Emerging", price: 118.94,  apiTicker: "ILMN" },
  JD:         { name: "JD.com",                            sector: "Consumer",    geography: "Emerging", price: 28.32,   apiTicker: "JD" },
  NEE:        { name: "NextEra Energy",                    sector: "Energy",      geography: "Emerging", price: 92.78,   apiTicker: "NEE" },
  MNST:       { name: "Monster Beverage Corp",             sector: "Consumer",    geography: "Emerging", price: 77.11,   apiTicker: "MNST" },
  SNOW:       { name: "Snowflake Inc",                     sector: "Tech",        geography: "Emerging", price: 178.66,  apiTicker: "SNOW" },
  MRNA:       { name: "Moderna Inc",                       sector: "Tech",        geography: "Emerging", price: 52.56,   apiTicker: "MRNA" },
  LULU:       { name: "Lululemon Athletica",               sector: "Consumer",    geography: "Emerging", price: 157.78,  apiTicker: "LULU" },
  OTLY:       { name: "Oatly Group AB",                    sector: "Consumer",    geography: "Emerging", price: 10.33,   apiTicker: "OTLY" },
  FSLR:       { name: "First Solar Inc",                   sector: "Energy",      geography: "Emerging", price: 196.07,  apiTicker: "FSLR" },
  SE:         { name: "Sea Limited",                       sector: "Consumer",    geography: "Emerging", price: 86.00,   apiTicker: "SE" },
  NET:        { name: "Cloudflare Inc",                    sector: "Tech",        geography: "Emerging", price: 212.45,  apiTicker: "NET" },
  XPEV:       { name: "XPeng Inc",                         sector: "Auto",        geography: "Emerging", price: 19.97,   apiTicker: "XPEV" },
  PDD:        { name: "PDD Holdings",                      sector: "Consumer",    geography: "Emerging", price: 102.65,  apiTicker: "PDD" },
  BIDU:       { name: "Baidu Inc",                         sector: "Tech",        geography: "Emerging", price: 124.07,  apiTicker: "BIDU" },
  XYZ:        { name: "Block Inc",                         sector: "Finance",     geography: "Emerging", price: 59.79,   apiTicker: "XYZ" },
  CROMPTON:   { name: "Crompton Greaves Consumer",         sector: "Consumer",    geography: "Emerging", price: 2.65,    apiTicker: "CROMPTON.NS" },
  NU:         { name: "Nubank",                            sector: "Finance",     geography: "Emerging", price: 13.89,   apiTicker: "NU" },
  "005930.KS":{ name: "Samsung Electronics",              sector: "Tech",        geography: "Emerging", price: 122.11,  apiTicker: "005930.KS" },
  CRWD:       { name: "CrowdStrike Holdings",              sector: "Tech",        geography: "Emerging", price: 441.78,  apiTicker: "CRWD" },
  VALE:       { name: "Vale SA",                           sector: "Industrials", geography: "Emerging", price: 14.68,   apiTicker: "VALE" },
  DDOG:       { name: "Datadog Inc",                       sector: "Tech",        geography: "Emerging", price: 124.52,  apiTicker: "DDOG" },
  "000660.KS":{ name: "SK Hynix",                         sector: "Tech",        geography: "Emerging", price: 605.56,  apiTicker: "000660.KS" },
  NIO:        { name: "Nio Inc",                           sector: "Auto",        geography: "Emerging", price: 5.86,    apiTicker: "NIO" },
  PETR4:      { name: "Petrobras",                         sector: "Energy",      geography: "Emerging", price: 8.38,    apiTicker: "PETR4" },
  PLTR:       { name: "Palantir Technologies",             sector: "Tech",        geography: "Emerging", price: 150.95,  apiTicker: "PLTR" },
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
          { ticker: "AAPL", name: "Apple Inc.", sector: "Tech", geography: "US", price: 255.76, cagr: 0.264, volatility: 0.2816, skewness: -0.15, alpha: 0.1087, recoveryTime: 451, normCagr: 0.6370743441, normVolatility: 0.1792093704, normSkewness: 0.967032967, normAlpha: 0.4852821012, normRecovery: 0.8845479065 },
          { ticker: "MSFT", name: "Microsoft Corp.", sector: "Tech", geography: "US", price: 401.86, cagr: 0.2094, volatility: 0.2548, skewness: -0.14, alpha: 0.0659, recoveryTime: 224, normCagr: 0.5960309705, normVolatility: 0.1399707174, normSkewness: 0.9692307692, normAlpha: 0.481118677, normRecovery: 0.9439891068 },
          { ticker: "JNJ", name: "Johnson & Johnson", sector: "Health", geography: "US", price: 242.04, cagr: 0.1075, volatility: 0.1692, skewness: -0.33, alpha: 0.044, recoveryTime: 31, normCagr: 0.5194317071, normVolatility: 0.01464128843, normSkewness: 0.9274725275, normAlpha: 0.4789883268, normRecovery: 0.9945272199 },
          { ticker: "JPM", name: "JPMorgan Chase", sector: "Finance", geography: "US", price: 282.89, cagr: 0.1637, volatility: 0.2757, skewness: -0.11, alpha: 0.0195, recoveryTime: 290, normCagr: 0.561677817, normVolatility: 0.1705710102, normSkewness: 0.9758241758, normAlpha: 0.4766050584, normRecovery: 0.9267066433 },
          { ticker: "XOM", name: "Exxon Mobil", sector: "Energy", geography: "US", price: 153.71, cagr: 0.075, volatility: 0.2488, skewness: -0.2, alpha: 0.023, recoveryTime: 673, normCagr: 0.4950011276, normVolatility: 0.1311859444, normSkewness: 0.956043956, normAlpha: 0.4769455253, normRecovery: 0.8264159837 },
          { ticker: "TSLA", name: "Tesla Inc.", sector: "Auto", geography: "US", price: 396.12, cagr: 0.4389, volatility: 0.5753, skewness: 0.01, alpha: 0.1802, recoveryTime: 708, normCagr: 0.7685484477, normVolatility: 0.6092240117, normSkewness: 0.9978021978, normAlpha: 0.4922373541, normRecovery: 0.8172510409 },
          { ticker: "PG", name: "Procter & Gamble", sector: "Consumer", geography: "US", price: 151.95, cagr: 0.0858, volatility: 0.1721, skewness: -0.11, alpha: 0.0256, recoveryTime: 350, normCagr: 0.5031195971, normVolatility: 0.01888726208, normSkewness: 0.9758241758, normAlpha: 0.4771984436, normRecovery: 0.9109953128 },
          { ticker: "V", name: "Visa Inc.", sector: "Finance", geography: "US", price: 309.8, cagr: 0.1974, volatility: 0.2483, skewness: -0.12, alpha: 0.0668, recoveryTime: 158, normCagr: 0.5870104488, normVolatility: 0.1304538799, normSkewness: 0.9736263736, normAlpha: 0.4812062257, normRecovery: 0.9612715703 },
          { ticker: "ASML", name: "ASML Holding", sector: "Tech", geography: "Global", price: 1200.8, cagr: 0.2444, volatility: 0.3551, skewness: -0.24, alpha: 0.0642, recoveryTime: 468, normCagr: 0.6223408254, normVolatility: 0.2868228404, normSkewness: 0.9472527473, normAlpha: 0.4809533074, normRecovery: 0.8800963628 },
          { ticker: "NVO", name: "Novo Nordisk", sector: "Health", geography: "Global", price: 38.62, cagr: 0.1593, volatility: 0.2939, skewness: -1.19, alpha: 0.0719, recoveryTime: 407.1, normCagr: 0.5583702924, normVolatility: 0.1972181552, normSkewness: 0.7384615385, normAlpha: 0.4817023346, normRecovery: 0.8960433633 },
          { ticker: "TMUS", name: "T-Mobile US", sector: "Telecom", geography: "US", price: 215.44, cagr: 0.1889, volatility: 0.3475, skewness: -1.65, alpha: 0.0728, recoveryTime: 542, normCagr: 0.5806209126, normVolatility: 0.2756954612, normSkewness: 0.6373626374, normAlpha: 0.4817898833, normRecovery: 0.8607190552 },
          { ticker: "PEP", name: "PepsiCo", sector: "Consumer", geography: "US", price: 161.44, cagr: 0.0867, volatility: 0.1762, skewness: -0.41, alpha: 0.0203, recoveryTime: 999, normCagr: 0.5037961362, normVolatility: 0.02489019034, normSkewness: 0.9098901099, normAlpha: 0.4766828794, normRecovery: 0.741051088 },
          { ticker: "GOOGL", name: "Alphabet Inc.", sector: "Tech", geography: "US", price: 305.96, cagr: 0.2065, volatility: 0.276, skewness: 0.12, alpha: 0.0651, recoveryTime: 448, normCagr: 0.5938510111, normVolatility: 0.1710102489, normSkewness: 0.9736263736, normAlpha: 0.481040856, normRecovery: 0.885333473 },
          { ticker: "AMZN", name: "Amazon Inc.", sector: "Consumer", geography: "US", price: 209.76, cagr: 0.2478, volatility: 0.3275, skewness: 0.03, alpha: 0.0921, recoveryTime: 470, normCagr: 0.6248966399, normVolatility: 0.2464128843, normSkewness: 0.9934065934, normAlpha: 0.4836673152, normRecovery: 0.8795726518 },
          { ticker: "TCS", name: "Tata Consultancy Services Ltd", sector: "Tech", geography: "India", price: 26.05, cagr: 0.168, volatility: 0.2448, skewness: 0.06, alpha: 0.1171, recoveryTime: 396.1, normCagr: 0.5649101706, normVolatility: 0.125329429, normSkewness: 0.9868131868, normAlpha: 0.4860992218, normRecovery: 0.8989237739 },
          { ticker: "NVDA", name: "Nvidia Corp.", sector: "Tech", geography: "US", price: 183.96, cagr: 0.4633, volatility: 0.4542, skewness: 0.17, alpha: 0.1937, recoveryTime: 223, normCagr: 0.7868901751, normVolatility: 0.4319180088, normSkewness: 0.9626373626, normAlpha: 0.4935505837, normRecovery: 0.9442509623 },
          { ticker: "KO", name: "Coca Cola", sector: "Consumer", geography: "US", price: 77.62, cagr: 0.0907, volatility: 0.1711, skewness: -0.71, alpha: 0.0246, recoveryTime: 491, normCagr: 0.5068029768, normVolatility: 0.01742313324, normSkewness: 0.843956044, normAlpha: 0.4771011673, normRecovery: 0.8740736861 },
          { ticker: "PFE", name: "Pfizer Inc.", sector: "Health", geography: "US", price: 26.97, cagr: 0.0631, volatility: 0.2204, skewness: 0.13, alpha: -0.016, recoveryTime: 1211.1, normCagr: 0.4860557769, normVolatility: 0.08960468521, normSkewness: 0.9714285714, normAlpha: 0.473151751, normRecovery: 0.6855115347 },
          { ticker: "BAC", name: "Bank of America", sector: "Finance", geography: "US", price: 47.66, cagr: 0.0989, volatility: 0.3327, skewness: -0.32, alpha: -0.0576, recoveryTime: 1788, normCagr: 0.5129669999, normVolatility: 0.2540263543, normSkewness: 0.9296703297, normAlpha: 0.4691050584, normRecovery: 0.5344470921 },
          { ticker: "HD", name: "Home Depot", sector: "Consumer", geography: "US", price: 341.32, cagr: 0.1967, volatility: 0.2334, skewness: -0.99, alpha: 0.0744, recoveryTime: 68, normCagr: 0.5864842517, normVolatility: 0.1086383602, normSkewness: 0.7824175824, normAlpha: 0.4819455253, normRecovery: 0.9848385661 },
          { ticker: "UNH", name: "UnitedHealth Group", sector: "Health", geography: "US", price: 281.8, cagr: 0.1763, volatility: 0.2756, skewness: -1.42, alpha: 0.0704, recoveryTime: 263.1, normCagr: 0.5711493648, normVolatility: 0.1704245974, normSkewness: 0.6879120879, normAlpha: 0.4815564202, normRecovery: 0.9337505564 },
          { ticker: "ORCL", name: "Oracle Corp.", sector: "Tech", geography: "US", price: 156.9, cagr: 0.1528, volatility: 0.298, skewness: 0.97, alpha: 0.0251, recoveryTime: 98.1, normCagr: 0.5534841765, normVolatility: 0.2032210835, normSkewness: 0.7868131868, normAlpha: 0.4771498054, normRecovery: 0.9769567153 },
          { ticker: "WMT", name: "Walmart Inc.", sector: "Consumer", geography: "US", price: 126.09, cagr: 0.144, volatility: 0.1959, skewness: -0.12, alpha: 0.0787, recoveryTime: 697, normCagr: 0.5468691273, normVolatility: 0.05373352855, normSkewness: 0.9736263736, normAlpha: 0.4823638132, normRecovery: 0.8201314515 },
          { ticker: "INTC", name: "Intel Corp.", sector: "Tech", geography: "US", price: 45.87, cagr: 0.0648, volatility: 0.3505, skewness: -0.55, alpha: -0.0726, recoveryTime: 1460.1, normCagr: 0.4873336841, normVolatility: 0.2800878477, normSkewness: 0.8791208791, normAlpha: 0.4676459144, normRecovery: 0.6203095132 },
          { ticker: "CSCO", name: "Cisco Systems", sector: "Tech", geography: "US", price: 78.56, cagr: 0.103, volatility: 0.2586, skewness: -0.84, alpha: -0.0125, recoveryTime: 723, normCagr: 0.5160490115, normVolatility: 0.145534407, normSkewness: 0.8153846154, normAlpha: 0.4734922179, normRecovery: 0.8133232083 },
          { ticker: "META", name: "Meta Platforms", sector: "Tech", geography: "US", price: 620.66, cagr: 0.2333, volatility: 0.3972, skewness: -0.43, alpha: 0.0557, recoveryTime: 442, normCagr: 0.6139968428, normVolatility: 0.3484626647, normSkewness: 0.9054945055, normAlpha: 0.4801264591, normRecovery: 0.886904606 },
          { ticker: "RELIANCE", name: "Reliance Industries Ltd", sector: "Energy", geography: "India", price: 61.0, cagr: 0.1313, volatility: 0.2692, skewness: 0.07, alpha: 0.0811, recoveryTime: 84, normCagr: 0.5373224085, normVolatility: 0.1610541728, normSkewness: 0.9846153846, normAlpha: 0.4825972763, normRecovery: 0.9806488779 },
          { ticker: "HDFCBANK", name: "HDFC Bank Ltd", sector: "Finance", geography: "India", price: 8.82, cagr: 0.1753, volatility: 0.2287, skewness: -0.17, alpha: 0.1206, recoveryTime: 227, normCagr: 0.5703976547, normVolatility: 0.1017569546, normSkewness: 0.9626373626, normAlpha: 0.4864396887, normRecovery: 0.9432035403 },
          { ticker: "SBIN", name: "State Bank of India", sector: "Finance", geography: "India", price: 11.3, cagr: 0.1087, volatility: 0.3221, skewness: 0.33, alpha: 0.0523, recoveryTime: 259, normCagr: 0.5203337593, normVolatility: 0.2385065886, normSkewness: 0.9274725275, normAlpha: 0.4797957198, normRecovery: 0.934824164 },
          { ticker: "ICICIBANK", name: "ICICI Bank Ltd", sector: "Finance", geography: "India", price: 13.6, cagr: 0.1554, volatility: 0.3101, skewness: 0.03, alpha: 0.0941, recoveryTime: 691, normCagr: 0.5554386229, normVolatility: 0.2209370425, normSkewness: 0.9934065934, normAlpha: 0.4838618677, normRecovery: 0.8217025845 },
          { ticker: "HCLTECH", name: "HCL Technologies Ltd", sector: "Tech", geography: "India", price: 14.3, cagr: 0.2241, volatility: 0.2777, skewness: -0.22, alpha: 0.156, recoveryTime: 104, normCagr: 0.6070811095, normVolatility: 0.1734992679, normSkewness: 0.9516483516, normAlpha: 0.4898832685, normRecovery: 0.9754117678 },
          { ticker: "INFY", name: "Infosys Ltd", sector: "Tech", geography: "India", price: 13.4, cagr: 0.1321, volatility: 0.272, skewness: -1.07, alpha: 0.0733, recoveryTime: 446, normCagr: 0.5379237766, normVolatility: 0.1651537335, normSkewness: 0.7648351648, normAlpha: 0.4818385214, normRecovery: 0.885857184 },
          { ticker: "SHILCTECH", name: "Shilchar Technologies Ltd", sector: "Energy", geography: "India", price: 39.96, cagr: -0.5835, volatility: 0.3543, skewness: 0.84, alpha: -0.9891, recoveryTime: 10.1, normCagr: 0.0, normVolatility: 0.2856515373, normSkewness: 0.8153846154, normAlpha: 0.3784922179, normRecovery: 1.0 },
          { ticker: "WIPRO", name: "Wipro Ltd", sector: "Tech", geography: "India", price: 2.16, cagr: 0.0908, volatility: 0.2609, skewness: -0.02, alpha: 0.0378, recoveryTime: 448.1, normCagr: 0.5068781478, normVolatility: 0.1489019034, normSkewness: 0.9956043956, normAlpha: 0.478385214, normRecovery: 0.8853072874 },
          { ticker: "HINDUNILVR", name: "Hindustan Unilever Ltd", sector: "Consumer", geography: "India", price: 23.33, cagr: 0.1666, volatility: 0.23, skewness: 0.87, alpha: 0.1407, recoveryTime: 485, normCagr: 0.5638577764, normVolatility: 0.1036603221, normSkewness: 0.8087912088, normAlpha: 0.4883949416, normRecovery: 0.8756448192 },
          { ticker: "ITC", name: "ITC Ltd", sector: "Consumer", geography: "India", price: 3.29, cagr: 0.1384, volatility: 0.2413, skewness: -0.59, alpha: 0.102, recoveryTime: 837, normCagr: 0.5426595505, normVolatility: 0.120204978, normSkewness: 0.8703296703, normAlpha: 0.4846303502, normRecovery: 0.7834716803 },
          { ticker: "ULTRACEMCO", name: "UltraTech Cement Ltd", sector: "Industrials", geography: "India", price: 116.65, cagr: 0.1744, volatility: 0.2656, skewness: -0.06, alpha: 0.1371, recoveryTime: 232, normCagr: 0.5697211155, normVolatility: 0.1557833089, normSkewness: 0.9868131868, normAlpha: 0.4880447471, normRecovery: 0.9418942627 },
          { ticker: "LT", name: "Larsen & Toubro Ltd", sector: "Industrials", geography: "India", price: 42.12, cagr: 0.127, volatility: 0.2808, skewness: -0.12, alpha: 0.0809, recoveryTime: 875, normCagr: 0.5340900549, normVolatility: 0.1780380673, normSkewness: 0.9736263736, normAlpha: 0.482577821, normRecovery: 0.773521171 },
          { ticker: "M&M", name: "Mahindra & Mahindra Ltd", sector: "Auto", geography: "India", price: 33.48, cagr: 0.1877, volatility: 0.2992, skewness: 0.14, alpha: 0.1435, recoveryTime: 602, normCagr: 0.5797188604, normVolatility: 0.2049780381, normSkewness: 0.9692307692, normAlpha: 0.4886673152, normRecovery: 0.8450077247 },
          { ticker: "SUNPHARMA", name: "Sun Pharmaceutical Industries Ltd", sector: "Health", geography: "India", price: 19.46, cagr: 0.1724, volatility: 0.2771, skewness: -0.33, alpha: 0.1572, recoveryTime: 1220, normCagr: 0.5682176953, normVolatility: 0.1726207906, normSkewness: 0.9274725275, normAlpha: 0.49, normRecovery: 0.6831810207 },
          { ticker: "BAJFINANCE", name: "Bajaj Finance Ltd", sector: "Finance", geography: "India", price: 9.29, cagr: 0.4361, volatility: 0.3485, skewness: -0.37, alpha: 0.3544, recoveryTime: 185, normCagr: 0.7664436593, normVolatility: 0.27715959, normSkewness: 0.9186813187, normAlpha: 0.5091828794, normRecovery: 0.9542014716 },
          { ticker: "POWERGRID", name: "Power Grid Corporation of India Ltd", sector: "Energy", geography: "India", price: 3.25, cagr: 0.1333, volatility: 0.2423, skewness: -0.26, alpha: 0.1028, recoveryTime: 155.1, normCagr: 0.5388258288, normVolatility: 0.1216691069, normSkewness: 0.9428571429, normAlpha: 0.4847081712, normRecovery: 0.9620309513 },
          { ticker: "MARUTI", name: "Maruti Suzuki India Ltd", sector: "Auto", geography: "India", price: 135.99, cagr: 0.1693, volatility: 0.2776, skewness: -0.11, alpha: 0.1278, recoveryTime: 938, normCagr: 0.5658873938, normVolatility: 0.1733528551, normSkewness: 0.9758241758, normAlpha: 0.4871400778, normRecovery: 0.757024274 },
          { ticker: "BHARTIARTL", name: "Bharti Airtel Ltd", sector: "Tech", geography: "India", price: 19.47, cagr: 0.1371, volatility: 0.3006, skewness: 0.23, alpha: 0.0927, recoveryTime: 463, normCagr: 0.5416823273, normVolatility: 0.2070278184, normSkewness: 0.9494505495, normAlpha: 0.4837256809, normRecovery: 0.8814056404 },
          { ticker: "NTPC", name: "NTPC Ltd", sector: "Energy", geography: "India", price: 4.15, cagr: 0.0695, volatility: 0.2609, skewness: -0.35, alpha: 0.0603, recoveryTime: 554, normCagr: 0.4908667218, normVolatility: 0.1489019034, normSkewness: 0.9230769231, normAlpha: 0.48057393, normRecovery: 0.8575767891 },
          { ticker: "KOTAKBANK", name: "Kotak Mahindra Bank Ltd", sector: "Finance", geography: "India", price: 3.96, cagr: 0.1607, volatility: 0.2736, skewness: -0.1, alpha: 0.1335, recoveryTime: 232, normCagr: 0.5594226866, normVolatility: 0.1674963397, normSkewness: 0.978021978, normAlpha: 0.4876945525, normRecovery: 0.9418942627 },
          { ticker: "AXISBANK", name: "Axis Bank Ltd", sector: "Finance", geography: "India", price: 12.93, cagr: 0.1297, volatility: 0.3361, skewness: -0.73, alpha: 0.079, recoveryTime: 580, normCagr: 0.5361196723, normVolatility: 0.2590043924, normSkewness: 0.8395604396, normAlpha: 0.4823929961, normRecovery: 0.8507685459 },
          { ticker: "HDFCLIFE", name: "HDFC Life Insurance Ltd", sector: "Finance", geography: "India", price: 6.76, cagr: 0.1036, volatility: 0.2929, skewness: -0.33, alpha: 0.0693, recoveryTime: 127, normCagr: 0.5165000376, normVolatility: 0.1957540264, normSkewness: 0.9274725275, normAlpha: 0.4814494163, normRecovery: 0.9693890911 },
          { ticker: "DABUR", name: "Dabur India Ltd", sector: "Consumer", geography: "India", price: 4.9, cagr: 0.1328, volatility: 0.2363, skewness: 0.01, alpha: 0.1187, recoveryTime: 199.1, normCagr: 0.5384499737, normVolatility: 0.1128843338, normSkewness: 0.9978021978, normAlpha: 0.4862548638, normRecovery: 0.950509309 },
          { ticker: "ASIANPAINT", name: "Asian Paints Ltd", sector: "Industrials", geography: "India", price: 23.87, cagr: 0.1975, volatility: 0.2491, skewness: -0.15, alpha: 0.1828, recoveryTime: 589.1, normCagr: 0.5870856198, normVolatility: 0.131625183, normSkewness: 0.967032967, normAlpha: 0.4924902724, normRecovery: 0.8483856608 },
          { ticker: "BRITANNIA", name: "Britannia Industries Ltd", sector: "Consumer", geography: "India", price: 62.74, cagr: 0.2679, volatility: 0.2491, skewness: 0.5, alpha: 0.2159, recoveryTime: 70, normCagr: 0.6400060137, normVolatility: 0.131625183, normSkewness: 0.8901098901, normAlpha: 0.4957101167, normRecovery: 0.9843148551 },
          { ticker: "DRREDDY", name: "Dr Reddy's Laboratories Ltd", sector: "Health", geography: "India", price: 13.96, cagr: 0.121, volatility: 0.2543, skewness: -0.21, alpha: 0.103, recoveryTime: 800, normCagr: 0.529579794, normVolatility: 0.139238653, normSkewness: 0.9538461538, normAlpha: 0.4847276265, normRecovery: 0.7931603341 },
          { ticker: "INDUSINDBK", name: "IndusInd Bank Ltd", sector: "Finance", geography: "India", price: 8.81, cagr: 0.1259, volatility: 0.39, skewness: -0.6, alpha: 0.0674, recoveryTime: 601.1, normCagr: 0.5332631737, normVolatility: 0.337920937, normSkewness: 0.8681318681, normAlpha: 0.4812645914, normRecovery: 0.8452433947 },
          { ticker: "SBILIFE", name: "SBI Life Insurance Ltd", sector: "Finance", geography: "India", price: 20.56, cagr: 0.1391, volatility: 0.2697, skewness: -0.6, alpha: 0.1147, recoveryTime: 470, normCagr: 0.5431857476, normVolatility: 0.1617862372, normSkewness: 0.8681318681, normAlpha: 0.4858657588, normRecovery: 0.8795726518 },
          { ticker: "VIMTALABS", name: "Vimta Labs", sector: "Industrials", geography: "India", price: 4.51, cagr: 0.2723, volatility: 0.5503, skewness: 0.83, alpha: 0.2422, recoveryTime: 486, normCagr: 0.6433135383, normVolatility: 0.5726207906, normSkewness: 0.8175824176, normAlpha: 0.4982684825, normRecovery: 0.8753829637 },
          { ticker: "TECHM", name: "Tech Mahindra Ltd", sector: "Tech", geography: "India", price: 14.58, cagr: 0.1471, volatility: 0.2987, skewness: -0.39, alpha: 0.1085, recoveryTime: 646, normCagr: 0.5491994287, normVolatility: 0.2042459736, normSkewness: 0.9142857143, normAlpha: 0.4852626459, normRecovery: 0.8334860824 },
          { ticker: "HINDALCO", name: "Hindalco Industries Ltd", sector: "Industrials", geography: "India", price: 9.83, cagr: 0.1206, volatility: 0.3907, skewness: -0.07, alpha: 0.0575, recoveryTime: 544, normCagr: 0.52927911, normVolatility: 0.3389458272, normSkewness: 0.9846153846, normAlpha: 0.4803015564, normRecovery: 0.8601953442 },
          { ticker: "IRB", name: "IRB Infrastructure", sector: "Industrials", geography: "India", price: 0.44, cagr: 0.0537, volatility: 0.4818, skewness: -0.11, alpha: -0.0168, recoveryTime: 577, normCagr: 0.4789897016, normVolatility: 0.4723279649, normSkewness: 0.9758241758, normAlpha: 0.47307393, normRecovery: 0.8515541124 },
          { ticker: "KNRCON", name: "KNR Constructions", sector: "Industrials", geography: "India", price: 1.34, cagr: 0.1822, volatility: 0.4233, skewness: 0.61, alpha: 0.1614, recoveryTime: 248, normCagr: 0.5755844546, normVolatility: 0.3866764275, normSkewness: 0.8659340659, normAlpha: 0.4904085603, normRecovery: 0.9377045746 },
          { ticker: "GMRAIRPORT", name: "GMR Airports", sector: "Industrials", geography: "India", price: 0.96, cagr: 0.0369, volatility: 0.4362, skewness: 0.02, alpha: 0.0108, recoveryTime: 2751, normCagr: 0.4663609712, normVolatility: 0.4055636896, normSkewness: 0.9956043956, normAlpha: 0.4757587549, normRecovery: 0.2822802378 },
          { ticker: "TSM", name: "Taiwan Semiconductor Manufacturing Co.", sector: "Tech", geography: "Global", price: 338.31, cagr: 0.2631, volatility: 0.3082, skewness: 0.02, alpha: 0.1108, recoveryTime: 487, normCagr: 0.636397805, normVolatility: 0.2181551977, normSkewness: 0.9956043956, normAlpha: 0.4854863813, normRecovery: 0.8751211082 },
          { ticker: "SAP", name: "SAP SE", sector: "Tech", geography: "Global", price: 190.87, cagr: 0.1261, volatility: 0.2644, skewness: -1.15, alpha: 0.0067, recoveryTime: 429, normCagr: 0.5334135157, normVolatility: 0.1540263543, normSkewness: 0.7472527473, normAlpha: 0.4753599222, normRecovery: 0.8903087276 },
          { ticker: "NOK", name: "Nokia Corp.", sector: "Tech", geography: "Global", price: 8.24, cagr: -0.0126, volatility: 0.424, skewness: -0.46, alpha: -0.1318, recoveryTime: 834.1, normCagr: 0.4291513193, normVolatility: 0.3877013177, normSkewness: 0.8989010989, normAlpha: 0.4618871595, normRecovery: 0.7842310613 },
          { ticker: "SONY", name: "Sony Group Corp.", sector: "Tech", geography: "Global", price: 21.65, cagr: 0.1038, volatility: 0.3147, skewness: 0.16, alpha: -1.12, recoveryTime: 1641, normCagr: 0.5166503796, normVolatility: 0.2276720351, normSkewness: 0.9648351648, normAlpha: 0.3657587549, normRecovery: 0.5729398518 },
          { ticker: "UBS", name: "UBS Group AG", sector: "Finance", geography: "Global", price: 36.8, cagr: 0.0935, volatility: 0.332, skewness: -0.1, alpha: -4.88, recoveryTime: 595, normCagr: 0.5089077652, normVolatility: 0.2530014641, normSkewness: 0.978021978, normAlpha: 0.0, normRecovery: 0.8468407133 },
          { ticker: "BNP", name: "BNP Paribas", sector: "Finance", geography: "Global", price: 97.35, cagr: 0.072, volatility: 0.3453, skewness: -0.25, alpha: -0.0363, recoveryTime: 545, normCagr: 0.4927459971, normVolatility: 0.2724743777, normSkewness: 0.9450549451, normAlpha: 0.4711770428, normRecovery: 0.8599334887 },
          { ticker: "SAN", name: "Banco Santander SA", sector: "Finance", geography: "Global", price: 10.77, cagr: 0.034, volatility: 0.3724, skewness: -0.4, alpha: -0.1154, recoveryTime: 1675, normCagr: 0.4641810118, normVolatility: 0.3121522694, normSkewness: 0.9120879121, normAlpha: 0.4634824903, normRecovery: 0.5640367645 },
          { ticker: "HSBC", name: "HSBC Holdings Plc", sector: "Finance", geography: "Global", price: 15.0, cagr: 0.0744, volatility: 0.2438, skewness: -0.37, alpha: -0.0228, recoveryTime: 1200, normCagr: 0.4945501015, normVolatility: 0.1238653001, normSkewness: 0.9186813187, normAlpha: 0.4724902724, normRecovery: 0.6884181309 },
          { ticker: "ULVR", name: "Unilever Plc", sector: "Consumer", geography: "Global", price: 63.99, cagr: 0.0532, volatility: 0.1905, skewness: 0.34, alpha: 0.029, recoveryTime: 916.1, normCagr: 0.4786138465, normVolatility: 0.0458272328, normSkewness: 0.9252747253, normAlpha: 0.4775291829, normRecovery: 0.7627589096 },
          { ticker: "SMFG", name: "Sumitomo Mitsui Financial Group", sector: "Finance", geography: "Global", price: 19.1, cagr: 0.083, volatility: 0.2755, skewness: -0.07, alpha: -0.0146, recoveryTime: 1425, normCagr: 0.5010148087, normVolatility: 0.1702781845, normSkewness: 0.9846153846, normAlpha: 0.4732879377, normRecovery: 0.6295006415 },
          { ticker: "RY", name: "Royal Bank of Canada", sector: "Finance", geography: "Global", price: 160.36, cagr: 0.1157, volatility: 0.2032, skewness: -0.23, alpha: 0.0168, recoveryTime: 242, normCagr: 0.5255957303, normVolatility: 0.06442166911, normSkewness: 0.9494505495, normAlpha: 0.4763424125, normRecovery: 0.9392757077 },
          { ticker: "LOR", name: "L'Oréal SA", sector: "Consumer", geography: "Global", price: 404.36, cagr: 0.1473, volatility: 0.2434, skewness: 4.55, alpha: 0.0944, recoveryTime: 190.1, normCagr: 0.5493497707, normVolatility: 0.1232796486, normSkewness: 0.0, normAlpha: 0.4838910506, normRecovery: 0.9528660085 },
          { ticker: "SIE", name: "Siemens AG", sector: "Industrials", geography: "Global", price: 252.29, cagr: 0.1324, volatility: 0.2598, skewness: -0.14, alpha: 0.0394, recoveryTime: 159, normCagr: 0.5381492896, normVolatility: 0.1472913616, normSkewness: 0.9692307692, normAlpha: 0.478540856, normRecovery: 0.9610097148 },
          { ticker: "SHEL", name: "Shell Plc", sector: "Energy", geography: "Global", price: 89.43, cagr: 0.0633, volatility: 0.2783, skewness: -0.81, alpha: -0.0427, recoveryTime: 811, normCagr: 0.4862061189, normVolatility: 0.1743777452, normSkewness: 0.821978022, normAlpha: 0.4705544747, normRecovery: 0.7902799235 },
          { ticker: "BP", name: "BP Plc", sector: "Energy", geography: "Global", price: 7.13, cagr: 0.0198, volatility: 0.3038, skewness: -0.73, alpha: -0.0868, recoveryTime: 832, normCagr: 0.4535067278, normVolatility: 0.2117130307, normSkewness: 0.8395604396, normAlpha: 0.4662645914, normRecovery: 0.7847809579 },
          { ticker: "BHP", name: "BHP Group Ltd", sector: "Industrials", geography: "Global", price: 34.81, cagr: 0.0439, volatility: 0.3238, skewness: -0.23, alpha: -0.0913, recoveryTime: 1786, normCagr: 0.4716229422, normVolatility: 0.2409956076, normSkewness: 0.9494505495, normAlpha: 0.4658268482, normRecovery: 0.5349708031 },
          { ticker: "NESN", name: "Nestlé SA", sector: "Consumer", geography: "Global", price: 101.6, cagr: 0.0588, volatility: 0.1592, skewness: -0.18, alpha: 0.0233, recoveryTime: 1360.1, normCagr: 0.4828234233, normVolatility: 0.0, normSkewness: 0.9604395604, normAlpha: 0.4769747082, normRecovery: 0.646495064 },
          { ticker: "NVS", name: "Novartis AG", sector: "Health", geography: "Global", price: 153.44, cagr: 0.1099, volatility: 0.1853, skewness: -0.26, alpha: 0.0406, recoveryTime: 824, normCagr: 0.5212358115, normVolatility: 0.03821376281, normSkewness: 0.9428571429, normAlpha: 0.4786575875, normRecovery: 0.7868758019 },
          { ticker: "TAK", name: "Takeda Pharmaceutical Co.", sector: "Health", geography: "Global", price: 17.77, cagr: -0.0155, volatility: 0.2183, skewness: -0.73, alpha: -0.0666, recoveryTime: 1727.1, normCagr: 0.4269713598, normVolatility: 0.08653001464, normSkewness: 0.8395604396, normAlpha: 0.468229572, normRecovery: 0.5503940925 },
          { ticker: "RHHBY", name: "Roche Holding AG", sector: "Health", geography: "Global", price: 50.12, cagr: 0.092, volatility: 0.2148, skewness: -0.04, alpha: 0.0232, recoveryTime: 565, normCagr: 0.5077802, normVolatility: 0.08140556369, normSkewness: 0.9912087912, normAlpha: 0.4769649805, normRecovery: 0.8546963785 },
          { ticker: "RIO", name: "Rio Tinto Group", sector: "Industrials", geography: "Global", price: 87.83, cagr: 0.0851, volatility: 0.335, skewness: 0.03, alpha: -0.0485, recoveryTime: 757, normCagr: 0.5025934, normVolatility: 0.2573938507, normSkewness: 0.9934065934, normAlpha: 0.4699902724, normRecovery: 0.804420121 },
          { ticker: "SNY", name: "Sanofi SA", sector: "Health", geography: "Global", price: 43.6, cagr: 0.0526, volatility: 0.2426, skewness: -0.96, alpha: -0.0268, recoveryTime: 198, normCagr: 0.4781628204, normVolatility: 0.1221083455, normSkewness: 0.789010989, normAlpha: 0.4721011673, normRecovery: 0.95079735 },
          { ticker: "AZN", name: "AstraZeneca Plc", sector: "Health", geography: "Global", price: 189.9, cagr: 0.1312, volatility: 0.2379, skewness: -0.4, alpha: 5.4, recoveryTime: 397, normCagr: 0.5372472375, normVolatility: 0.11522694, normSkewness: 0.9120879121, normAlpha: 1.0, normRecovery: 0.8986881039 },
          { ticker: "ADANIENT", name: "Adani Enterprises", sector: "Industrials", geography: "Emerging", price: 21.18, cagr: 0.2573, volatility: 0.5171, skewness: -1.41, alpha: 0.2008, recoveryTime: 533, normCagr: 0.6320378862, normVolatility: 0.524011713, normSkewness: 0.6901098901, normAlpha: 0.4942412451, normRecovery: 0.8630757548 },
          { ticker: "ADANIGREEN", name: "Adani Green Energy", sector: "Energy", geography: "Emerging", price: 9.33, cagr: 0.5853, volatility: 0.5459, skewness: 0.18, alpha: 0.3937, recoveryTime: 315.1, normCagr: 0.8785988123, normVolatility: 0.5661786237, normSkewness: 0.9604395604, normAlpha: 0.5130058366, normRecovery: 0.92013407 },
          { ticker: "ETERNAL", name: "Zomato Ltd", sector: "Consumer", geography: "Emerging", price: 2.33, cagr: 0.1951, volatility: 0.4878, skewness: -0.01, alpha: 0.1358, recoveryTime: 574, normCagr: 0.5852815154, normVolatility: 0.4811127379, normSkewness: 0.9978021978, normAlpha: 0.4879182879, normRecovery: 0.852339679 },
          { ticker: "PAYTM", name: "One97 Communications (Paytm)", sector: "Finance", geography: "Emerging", price: 10.56, cagr: -0.0436, volatility: 0.5342, skewness: -0.65, alpha: -0.0724, recoveryTime: 895.1, normCagr: 0.4058483049, normVolatility: 0.5490483163, normSkewness: 0.8571428571, normAlpha: 0.4676653696, normRecovery: 0.7682578753 },
          { ticker: "ADANIPOWER", name: "Adani Power", sector: "Energy", geography: "Emerging", price: 1.59, cagr: 0.1316, volatility: 0.5015, skewness: 0.21, alpha: 0.1048, recoveryTime: 1072, normCagr: 0.5375479215, normVolatility: 0.5011713031, normSkewness: 0.9538461538, normAlpha: 0.4849027237, normRecovery: 0.7219356359 },
          { ticker: "ADANIPORTS", name: "Adani Ports & SEZ", sector: "Industrials", geography: "Emerging", price: 14.78, cagr: 0.1817, volatility: 0.3818, skewness: -0.66, alpha: 0.1381, recoveryTime: 396, normCagr: 0.5752085996, normVolatility: 0.3259150805, normSkewness: 0.8549450549, normAlpha: 0.4881420233, normRecovery: 0.8989499594 },
          { ticker: "NYKAA", name: "FSN E-Commerce Ventures", sector: "Consumer", geography: "Emerging", price: 2.57, cagr: -0.0759, volatility: 0.3078, skewness: 0.21, alpha: -0.1218, recoveryTime: 512.1, normCagr: 0.3815680674, normVolatility: 0.2175695461, normSkewness: 0.9538461538, normAlpha: 0.4628599222, normRecovery: 0.8685485349 },
          { ticker: "NAUKRI", name: "Info Edge India", sector: "Tech", geography: "Emerging", price: 10.27, cagr: 0.2424, volatility: 0.3539, skewness: 0.48, alpha: 0.2163, recoveryTime: 792, normCagr: 0.6208374051, normVolatility: 0.2850658858, normSkewness: 0.8945054945, normAlpha: 0.4957490272, normRecovery: 0.7952551782 },
          { ticker: "LTTS", name: "L&T Technology Services", sector: "Tech", geography: "Emerging", price: 37.5, cagr: 0.2069, volatility: 0.3502, skewness: 0.42, alpha: 0.1582, recoveryTime: 639, normCagr: 0.5941516951, normVolatility: 0.2796486091, normSkewness: 0.9076923077, normAlpha: 0.4900972763, normRecovery: 0.8353190709 },
          { ticker: "IRCTC", name: "Indian Railway Catering & Tourism", sector: "Consumer", geography: "Emerging", price: 5.7, cagr: 0.2927, volatility: 0.3765, skewness: -0.21, alpha: 0.2246, recoveryTime: 344, normCagr: 0.6586484252, normVolatility: 0.3181551977, normSkewness: 0.9538461538, normAlpha: 0.4965564202, normRecovery: 0.9125664458 },
          { ticker: "TRENT", name: "Trent Ltd", sector: "Consumer", geography: "Emerging", price: 37.82, cagr: 0.293, volatility: 0.337, skewness: 0.41, alpha: 0.2378, recoveryTime: 425.1, normCagr: 0.6588739382, normVolatility: 0.2603221083, normSkewness: 0.9098901099, normAlpha: 0.4978404669, normRecovery: 0.8913299641 },
          { ticker: "PIIND", name: "PI Industries", sector: "Industrials", geography: "Emerging", price: 31.34, cagr: 0.3053, volatility: 0.3447, skewness: 0.71, alpha: 0.2632, recoveryTime: 153.1, normCagr: 0.6681199729, normVolatility: 0.2715959004, normSkewness: 0.843956044, normAlpha: 0.500311284, normRecovery: 0.9625546623 },
          { ticker: "BALRAMCHIN", name: "Balrampur Chini Mills", sector: "Consumer", geography: "Emerging", price: 5.26, cagr: 0.0897, volatility: 0.4383, skewness: 0.27, alpha: 0.0416, recoveryTime: 1663, normCagr: 0.5060512666, normVolatility: 0.4086383602, normSkewness: 0.9406593407, normAlpha: 0.4787548638, normRecovery: 0.5671790306 },
          { ticker: "AARTIIND", name: "Aarti Industries", sector: "Industrials", geography: "Emerging", price: 4.54, cagr: 0.2637, volatility: 0.3481, skewness: 0.07, alpha: 0.2337, recoveryTime: 1513.1, normCagr: 0.6368488311, normVolatility: 0.2765739385, normSkewness: 0.9846153846, normAlpha: 0.4974416342, normRecovery: 0.6064311713 },
          { ticker: "COFORGE", name: "Coforge Ltd", sector: "Tech", geography: "Emerging", price: 11.8, cagr: 0.2968, volatility: 0.3877, skewness: 0.07, alpha: 0.2253, recoveryTime: 136, normCagr: 0.6617304367, normVolatility: 0.3345534407, normSkewness: 0.9846153846, normAlpha: 0.4966245136, normRecovery: 0.9670323915 },
          { ticker: "TATACOMM", name: "Tata Communications", sector: "Tech", geography: "Emerging", price: 15.15, cagr: 0.1613, volatility: 0.3451, skewness: 0.43, alpha: 0.1138, recoveryTime: 304, normCagr: 0.5598737127, normVolatility: 0.272181552, normSkewness: 0.9054945055, normAlpha: 0.4857782101, normRecovery: 0.9230406662 },
          { ticker: "DMART", name: "Avenue Supermarts", sector: "Consumer", geography: "Emerging", price: 41.3, cagr: 0.2239, volatility: 0.3136, skewness: 0.34, alpha: 0.1979, recoveryTime: 850, normCagr: 0.6069307675, normVolatility: 0.2260614934, normSkewness: 0.9252747253, normAlpha: 0.493959144, normRecovery: 0.7800675587 },
          { ticker: "POLICYBZR", name: "PB Fintech (PolicyBazaar)", sector: "Finance", geography: "Emerging", price: 15.58, cagr: 0.1065, volatility: 0.4672, skewness: 0.36, alpha: 0.0644, recoveryTime: 592, normCagr: 0.518679997, normVolatility: 0.4509516837, normSkewness: 0.9208791209, normAlpha: 0.4809727626, normRecovery: 0.8476262798 },
          { ticker: "PERSISTENT", name: "Persistent Systems", sector: "Tech", geography: "Emerging", price: 50.1, cagr: 0.3157, volatility: 0.3304, skewness: 0.01, alpha: 0.2419, recoveryTime: 85, normCagr: 0.6759377584, normVolatility: 0.250658858, normSkewness: 0.9978021978, normAlpha: 0.4982392996, normRecovery: 0.9803870224 },
          { ticker: "DEEPAKNTR", name: "Deepak Nitrite", sector: "Industrials", geography: "Emerging", price: 15.61, cagr: 0.3663, volatility: 0.3856, skewness: 0.33, alpha: 0.2847, recoveryTime: 483.1, normCagr: 0.7139742915, normVolatility: 0.3314787701, normSkewness: 0.9274725275, normAlpha: 0.5024027237, normRecovery: 0.8761423447 },
          { ticker: "VBL", name: "Varun Beverages", sector: "Consumer", geography: "Emerging", price: 4.34, cagr: 0.3758, volatility: 0.3479, skewness: 0.3, alpha: 0.2744, recoveryTime: 241, normCagr: 0.7211155378, normVolatility: 0.2762811127, normSkewness: 0.9340659341, normAlpha: 0.5014007782, normRecovery: 0.9395375632 },
          { ticker: "BABA", name: "Alibaba Group", sector: "Consumer", geography: "Emerging", price: 135.21, cagr: 0.045, volatility: 0.4164, skewness: 0.69, alpha: -0.0591, recoveryTime: 727.1, normCagr: 0.4724498233, normVolatility: 0.3765739385, normSkewness: 0.8483516484, normAlpha: 0.468959144, normRecovery: 0.8122496007 },
          { ticker: "LI", name: "Li Auto", sector: "Auto", geography: "Emerging", price: 17.33, cagr: 0.0052, volatility: 0.6933, skewness: 0.29, alpha: -0.1516, recoveryTime: 274, normCagr: 0.4425317598, normVolatility: 0.7819912152, normSkewness: 0.9362637363, normAlpha: 0.4599610895, normRecovery: 0.9308963314 },
          { ticker: "TCEHY", name: "Tencent Holdings", sector: "Tech", geography: "Emerging", price: 69.94, cagr: 0.2049, volatility: 0.3704, skewness: 0.29, alpha: 0.0824, recoveryTime: 619.1, normCagr: 0.5926482748, normVolatility: 0.3092240117, normSkewness: 0.9362637363, normAlpha: 0.4827237354, normRecovery: 0.8405299955 },
          { ticker: "ADYEY", name: "Adyen NV", sector: "Finance", geography: "Emerging", price: 10.34, cagr: 0.1602, volatility: 0.5108, skewness: -1.19, alpha: -0.0144, recoveryTime: 758.1, normCagr: 0.5590468315, normVolatility: 0.5147877013, normSkewness: 0.7384615385, normAlpha: 0.473307393, normRecovery: 0.8041320799 },
          { ticker: "KEI", name: "KEI Industries", sector: "Industrials", geography: "Emerging", price: 44.2, cagr: 0.3658, volatility: 0.4688, skewness: 0.61, alpha: 0.2996, recoveryTime: 395, normCagr: 0.7135984364, normVolatility: 0.4532942899, normSkewness: 0.8659340659, normAlpha: 0.5038521401, normRecovery: 0.8992118149 },
          { ticker: "POLYCAB", name: "Polycab India", sector: "Industrials", geography: "Emerging", price: 77.77, cagr: 0.4501, volatility: 0.3639, skewness: -1.76, alpha: 0.346, recoveryTime: 288, normCagr: 0.7769676013, normVolatility: 0.2997071742, normSkewness: 0.6131868132, normAlpha: 0.5083657588, normRecovery: 0.9272303543 },
          { ticker: "PAGEIND", name: "Page Industries", sector: "Consumer", geography: "Emerging", price: 326.62, cagr: 0.2771, volatility: 0.3121, skewness: 0.6, alpha: 0.2339, recoveryTime: 542, normCagr: 0.646921747, normVolatility: 0.2238653001, normSkewness: 0.8681318681, normAlpha: 0.4974610895, normRecovery: 0.8607190552 },
          { ticker: "SHOP", name: "Shopify Inc", sector: "Consumer", geography: "Emerging", price: 122.96, cagr: 0.5351, volatility: 0.6007, skewness: 0.5, alpha: 0.2415, recoveryTime: 1109, normCagr: 0.8408629632, normVolatility: 0.6464128843, normSkewness: 0.8901098901, normAlpha: 0.4982003891, normRecovery: 0.7122469821 },
          { ticker: "MELI", name: "MercadoLibre Inc", sector: "Consumer", geography: "Emerging", price: 1670.0, cagr: 0.2616, volatility: 0.4627, skewness: 0.32, alpha: 0.0692, recoveryTime: 791, normCagr: 0.6352702398, normVolatility: 0.444363104, normSkewness: 0.9296703297, normAlpha: 0.4814396887, normRecovery: 0.7955170337 },
          { ticker: "2454", name: "MediaTek", sector: "Tech", geography: "Emerging", price: 53.43, cagr: 0.1121, volatility: 0.3583, skewness: 0.04, alpha: 0.0551, recoveryTime: 1319, normCagr: 0.5228895738, normVolatility: 0.2915080527, normSkewness: 0.9912087912, normAlpha: 0.4800680934, normRecovery: 0.6572573254 },
          { ticker: "RIVN", name: "Rivian Automotive", sector: "Auto", geography: "Emerging", price: 14.86, cagr: -0.3257, volatility: 0.7843, skewness: -0.08, alpha: -0.5785, recoveryTime: 881.1, normCagr: 0.1937908742, normVolatility: 0.91522694, normSkewness: 0.9824175824, normAlpha: 0.4184338521, normRecovery: 0.7719238524 },
          { ticker: "ENPH", name: "Enphase Energy", sector: "Energy", geography: "Emerging", price: 44.07, cagr: 0.1131, volatility: 0.7943, skewness: -0.26, alpha: -0.0778, recoveryTime: 756, normCagr: 0.5236412839, normVolatility: 0.9298682284, normSkewness: 0.9428571429, normAlpha: 0.4671400778, normRecovery: 0.8046819765 },
          { ticker: "BYDDF", name: "BYD Co Ltd", sector: "Auto", geography: "Emerging", price: 12.36, cagr: 0.0937, volatility: 0.4922, skewness: 0.4, alpha: -0.0232, recoveryTime: 3213, normCagr: 0.5090581072, normVolatility: 0.4875549048, normSkewness: 0.9120879121, normAlpha: 0.4724513619, normRecovery: 0.161302993 },
          { ticker: "ITUB", name: "Itaú Unibanco", sector: "Finance", geography: "Emerging", price: 7.98, cagr: 0.0404, volatility: 0.3848, skewness: -0.23, alpha: -0.0828, recoveryTime: 732, normCagr: 0.4689919567, normVolatility: 0.3303074671, normSkewness: 0.9494505495, normAlpha: 0.4666536965, normRecovery: 0.8109665087 },
          { ticker: "STNE", name: "StoneCo Ltd", sector: "Finance", geography: "Emerging", price: 13.81, cagr: -0.093, volatility: 0.6808, skewness: -0.32, alpha: -0.3277, recoveryTime: 448.1, normCagr: 0.3687138239, normVolatility: 0.7636896047, normSkewness: 0.9296703297, normAlpha: 0.4428307393, normRecovery: 0.8853072874 },
          { ticker: "BNTX", name: "BioNTech SE", sector: "Tech", geography: "Emerging", price: 91.19, cagr: 0.3597, volatility: 0.7557, skewness: 0.58, alpha: 0.1956, recoveryTime: 1092.1, normCagr: 0.7090130046, normVolatility: 0.8733528551, normSkewness: 0.8725274725, normAlpha: 0.4937354086, normRecovery: 0.7166723402 },
          { ticker: "ILMN", name: "Illumina Inc", sector: "Tech", geography: "Emerging", price: 118.94, cagr: 0.0973, volatility: 0.427, skewness: -0.44, alpha: -0.0362, recoveryTime: 1331.1, normCagr: 0.5117642637, normVolatility: 0.3920937042, normSkewness: 0.9032967033, normAlpha: 0.4711867704, normRecovery: 0.6540888738 },
          { ticker: "JD", name: "JD.com", sector: "Consumer", geography: "Emerging", price: 28.32, cagr: 0.0363, volatility: 0.4743, skewness: 0.56, alpha: -0.0841, recoveryTime: 1112.1, normCagr: 0.4659099451, normVolatility: 0.4613469985, normSkewness: 0.8769230769, normAlpha: 0.4665272374, normRecovery: 0.71143523 },
          { ticker: "NEE", name: "NextEra Energy", sector: "Energy", geography: "Emerging", price: 92.78, cagr: 0.1521, volatility: 0.224, skewness: -0.48, alpha: 0.0707, recoveryTime: 736, normCagr: 0.5529579794, normVolatility: 0.09487554905, normSkewness: 0.8945054945, normAlpha: 0.4815856031, normRecovery: 0.8099190866 },
          { ticker: "MNST", name: "Monster Beverage Corp", sector: "Consumer", geography: "Emerging", price: 77.11, cagr: 0.218, volatility: 0.3022, skewness: 0.58, alpha: 0.108, recoveryTime: 661, normCagr: 0.6024956777, normVolatility: 0.2093704246, normSkewness: 0.8725274725, normAlpha: 0.4852140078, normRecovery: 0.8295582498 },
          { ticker: "SNOW", name: "Snowflake Inc", sector: "Tech", geography: "Emerging", price: 178.66, cagr: -0.0273, volatility: 0.6016, skewness: 0.26, alpha: -0.2643, recoveryTime: 1025.1, normCagr: 0.4181011802, normVolatility: 0.6477306003, normSkewness: 0.9428571429, normAlpha: 0.4489980545, normRecovery: 0.7342166592 },
          { ticker: "MRNA", name: "Moderna Inc", sector: "Tech", geography: "Emerging", price: 52.56, cagr: 0.0674, volatility: 0.7137, skewness: 0.19, alpha: -0.0363, recoveryTime: 1564.1, normCagr: 0.4892881305, normVolatility: 0.8118594436, normSkewness: 0.9582417582, normAlpha: 0.4711770428, normRecovery: 0.5930765404 },
          { ticker: "LULU", name: "Lululemon Athletica", sector: "Consumer", geography: "Emerging", price: 157.78, cagr: 0.1765, volatility: 0.4179, skewness: -0.91, alpha: 2.81, recoveryTime: 623.1, normCagr: 0.5712997068, normVolatility: 0.3787701318, normSkewness: 0.8, normAlpha: 0.7480544747, normRecovery: 0.8394825735 },
          { ticker: "OTLY", name: "Oatly Group AB", sector: "Consumer", geography: "Emerging", price: 10.33, cagr: -0.5447, volatility: 0.7948, skewness: 0.13, alpha: -0.961, recoveryTime: 1355.1, normCagr: 0.02916635345, normVolatility: 0.9306002928, normSkewness: 0.9714285714, normAlpha: 0.3812256809, normRecovery: 0.6478043416 },
          { ticker: "FSLR", name: "First Solar Inc", sector: "Energy", geography: "Emerging", price: 196.07, cagr: 0.0419, volatility: 0.5349, skewness: 0.34, alpha: -0.0977, recoveryTime: 3829, normCagr: 0.4701195219, normVolatility: 0.5500732064, normSkewness: 0.9252747253, normAlpha: 0.4652042802, normRecovery: 0.0 },
          { ticker: "SE", name: "Sea Limited", sector: "Consumer", geography: "Emerging", price: 86.0, cagr: 0.2857, volatility: 0.6249, skewness: 0.06, alpha: 0.0766, recoveryTime: 820.1, normCagr: 0.6533864542, normVolatility: 0.6818448023, normSkewness: 0.9868131868, normAlpha: 0.4821595331, normRecovery: 0.7878970384 },
          { ticker: "NET", name: "Cloudflare Inc", sector: "Tech", geography: "Emerging", price: 212.45, cagr: 0.4622, volatility: 0.6672, skewness: 0.01, alpha: 0.1842, recoveryTime: 1034, normCagr: 0.786063294, normVolatility: 0.7437774524, normSkewness: 0.9978021978, normAlpha: 0.4926264591, normRecovery: 0.7318861452 },
          { ticker: "XPEV", name: "XPeng Inc", sector: "Auto", geography: "Emerging", price: 19.97, cagr: -0.0084, volatility: 0.8302, skewness: 0.93, alpha: -0.2118, recoveryTime: 708.1, normCagr: 0.4323085018, normVolatility: 0.9824304539, normSkewness: 0.7956043956, normAlpha: 0.4541050584, normRecovery: 0.8172248553 },
          { ticker: "PDD", name: "PDD Holdings", sector: "Consumer", geography: "Emerging", price: 102.65, cagr: 0.2148, volatility: 0.6979, skewness: 0.29, alpha: 0.0758, recoveryTime: 390.1, normCagr: 0.6000902052, normVolatility: 0.7887262079, normSkewness: 0.9362637363, normAlpha: 0.4820817121, normRecovery: 0.9004949069 },
          { ticker: "BIDU", name: "Baidu Inc", sector: "Tech", geography: "Emerging", price: 124.07, cagr: 0.0752, volatility: 0.436, skewness: 0.51, alpha: -0.0567, recoveryTime: 619.1, normCagr: 0.4951514696, normVolatility: 0.4052708638, normSkewness: 0.8879120879, normAlpha: 0.469192607, normRecovery: 0.8405299955 },
          { ticker: "XYZ", name: "Block Inc", sector: "Finance", geography: "Emerging", price: 59.79, cagr: 0.172, volatility: 0.5755, skewness: -0.6, alpha: -0.0624, recoveryTime: 816.1, normCagr: 0.5679170112, normVolatility: 0.6095168375, normSkewness: 0.8681318681, normAlpha: 0.4686381323, normRecovery: 0.7889444604 },
          { ticker: "CROMPTON", name: "Crompton Greaves Consumer", sector: "Consumer", geography: "Emerging", price: 2.65, cagr: 0.0748, volatility: 0.3112, skewness: 0.27, alpha: 0.051, recoveryTime: 594.1, normCagr: 0.4948507855, normVolatility: 0.2225475842, normSkewness: 0.9406593407, normAlpha: 0.4796692607, normRecovery: 0.8470763833 },
          { ticker: "NU", name: "Nubank", sector: "Finance", geography: "Emerging", price: 13.89, cagr: 0.1263, volatility: 0.5986, skewness: -0.15, alpha: -0.0349, recoveryTime: 642, normCagr: 0.5335638578, normVolatility: 0.6433382138, normSkewness: 0.967032967, normAlpha: 0.4713132296, normRecovery: 0.8345335044 },
          { ticker: "005930.KS", name: "Samsung Electronics", sector: "Tech", geography: "Emerging", price: 122.11, cagr: 0.1557, volatility: 0.2737, skewness: 0.1, alpha: 0.1186, recoveryTime: 315, normCagr: 0.5556641359, normVolatility: 0.1676427526, normSkewness: 0.978021978, normAlpha: 0.4862451362, normRecovery: 0.9201602556 },
          { ticker: "CRWD", name: "CrowdStrike Holdings", sector: "Tech", geography: "Emerging", price: 441.78, cagr: 0.3755, volatility: 0.5592, skewness: -0.05, alpha: 0.1524, recoveryTime: 381, normCagr: 0.7208900248, normVolatility: 0.5856515373, normSkewness: 0.989010989, normAlpha: 0.4895330739, normRecovery: 0.902877792 },
          { ticker: "VALE", name: "Vale SA", sector: "Industrials", geography: "Emerging", price: 14.68, cagr: 0.0093, volatility: 0.4325, skewness: 0.07, alpha: -0.1315, recoveryTime: 2011, normCagr: 0.4456137713, normVolatility: 0.4001464129, normSkewness: 0.9846153846, normAlpha: 0.4619163424, normRecovery: 0.4760533138 },
          { ticker: "DDOG", name: "Datadog Inc", sector: "Tech", geography: "Emerging", price: 124.52, cagr: 0.2273, volatility: 0.5787, skewness: 0.35, alpha: 0.0321, recoveryTime: 930, normCagr: 0.609486582, normVolatility: 0.6142020498, normSkewness: 0.9230769231, normAlpha: 0.4778307393, normRecovery: 0.7591191181 },
          { ticker: "000660.KS", name: "SK Hynix", sector: "Tech", geography: "Emerging", price: 605.56, cagr: 0.2413, volatility: 0.3966, skewness: 0.04, alpha: 0.1944, recoveryTime: 850, normCagr: 0.6200105239, normVolatility: 0.3475841874, normSkewness: 0.9912087912, normAlpha: 0.493618677, normRecovery: 0.7800675587 },
          { ticker: "NIO", name: "Nio Inc", sector: "Auto", geography: "Emerging", price: 5.86, cagr: -0.0347, volatility: 0.8422, skewness: 1.23, alpha: -0.1938, recoveryTime: 1519.1, normCagr: 0.4125385251, normVolatility: 1.0, normSkewness: 0.7296703297, normAlpha: 0.4558560311, normRecovery: 0.6048600382 },
          { ticker: "PETR4", name: "Petrobras", sector: "Energy", geography: "Emerging", price: 8.38, cagr: 0.087, volatility: 0.4362, skewness: -0.92, alpha: -0.0167, recoveryTime: 1368, normCagr: 0.5040216493, normVolatility: 0.4055636896, normSkewness: 0.7978021978, normAlpha: 0.4730836576, normRecovery: 0.6444264055 },
          { ticker: "PLTR", name: "Palantir Technologies", sector: "Tech", geography: "Emerging", price: 150.95, cagr: 0.7468, volatility: 0.6945, skewness: 0.61, alpha: 0.2897, recoveryTime: 646, normCagr: 1.0, normVolatility: 0.7837481698, normSkewness: 0.8659340659, normAlpha: 0.5028891051, normRecovery: 0.8334860824 },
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
