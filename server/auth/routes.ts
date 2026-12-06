import type { Express } from "express";
import passport from "passport";
import bcrypt from "bcrypt";
import { authStorage } from "./storage";
import { isAuthenticated } from "./localAuth";

export function registerAuthRoutes(app: Express): void {
  // GET current user — keep claims.sub shape so rest of codebase works unchanged
  app.get("/api/auth/user", isAuthenticated, async (req: any, res) => {
    try {
      const user = await authStorage.getUser(req.user.id);
      if (!user) return res.status(404).json({ message: "User not found" });
      const { passwordHash: _, ...safeUser } = user as any;
      res.json({ ...safeUser, claims: { sub: user.id } });
    } catch {
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  // POST register
  app.post("/api/register", async (req: any, res, next) => {
    try {
      const { username, password, firstName, lastName } = req.body;
      if (!username || !password) {
        return res.status(400).json({ message: "Username and password required" });
      }
      const existing = await authStorage.getUserByUsername(username);
      if (existing) {
        return res.status(400).json({ message: "Username already taken" });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const user = await authStorage.upsertUser({
        username,
        passwordHash,
        firstName: firstName || username,
        lastName: lastName || "",
      });
      req.login(user, (err: any) => {
        if (err) return next(err);
        const { passwordHash: _, ...safeUser } = user as any;
        res.status(201).json({ ...safeUser, claims: { sub: user.id } });
      });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  // POST login
  app.post("/api/login", (req, res, next) => {
    passport.authenticate("local", (err: any, user: any, info: any) => {
      if (err) return next(err);
      if (!user) return res.status(401).json({ message: info?.message || "Invalid credentials" });
      req.login(user, (loginErr) => {
        if (loginErr) return next(loginErr);
        const { passwordHash: _, ...safeUser } = user as any;
        res.json({ ...safeUser, claims: { sub: user.id } });
      });
    })(req, res, next);
  });

  // POST logout
  app.post("/api/logout", (req, res) => {
    req.logout(() => res.json({ ok: true }));
  });
}
