/**
 * Local development auth — only active when LOCAL_DEV=true.
 * Bypasses OIDC and immediately authenticates a fixed test user.
 * Never use this in production.
 */

import type { Express, RequestHandler } from "express";
import session from "express-session";
import MemoryStore from "memorystore";
import { authStorage } from "./storage";

const DEV_USER_ID = "dev-local-001";

const DEV_USER = {
  claims: {
    sub: DEV_USER_ID,
    email: "dev@stoxify.local",
    first_name: "Dev",
    last_name: "User",
    profile_image_url: null,
    exp: Math.floor(Date.now() / 1000) + 86400 * 365,
  },
  access_token: "dev-access-token",
  refresh_token: null,
  expires_at: Math.floor(Date.now() / 1000) + 86400 * 365,
};

export function getSession() {
  const Store = MemoryStore(session);
  return session({
    secret: process.env.SESSION_SECRET || "dev-secret-local",
    store: new Store({ checkPeriod: 86400000 }),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, secure: false, maxAge: 86400000 },
  });
}

export async function setupAuth(app: Express): Promise<void> {
  app.use(getSession());

  app.use((req: any, _res, next) => {
    if (req.session?.devUser) req.user = req.session.devUser;
    next();
  });

  await authStorage.upsertUser({
    id: DEV_USER_ID,
    email: DEV_USER.claims.email,
    firstName: DEV_USER.claims.first_name,
    lastName: DEV_USER.claims.last_name,
    profileImageUrl: null,
  });

  console.log("[dev-auth] Local dev auth active — /api/login signs in instantly.");

  app.get("/api/login", (req: any, res) => {
    req.session.devUser = DEV_USER;
    res.redirect("/");
  });

  app.get("/api/logout", (req: any, res) => {
    req.session.destroy(() => res.redirect("/"));
  });
}

export const isAuthenticated: RequestHandler = (req, res, next) => {
  if ((req as any).user) return next();
  return res.status(401).json({ message: "Unauthorized" });
};
