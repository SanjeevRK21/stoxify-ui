import type { Express, RequestHandler } from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import bcrypt from "bcrypt";
import { authStorage } from "./storage";
import { pool } from "../db";

export function getSession() {
  const PgSession = connectPgSimple(session);
  return session({
    store: new PgSession({ pool }),
    secret: process.env.SESSION_SECRET || "dev-secret-fallback",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  });
}

export async function setupAuth(app: Express): Promise<void> {
  app.use(getSession());

  passport.use(
    new LocalStrategy(async (username, password, done) => {
      try {
        const user = await authStorage.getUserByUsername(username);
        if (!user) return done(null, false, { message: "Invalid credentials" });
        const valid = await bcrypt.compare(password, user.passwordHash || "");
        if (!valid) return done(null, false, { message: "Invalid credentials" });
        return done(null, user);
      } catch (e) {
        return done(e);
      }
    })
  );

  passport.serializeUser((user: any, done) => done(null, user.id));
  passport.deserializeUser(async (id: string, done) => {
    try {
      const user = await authStorage.getUser(id);
      if (!user) return done(null, false as any);
      // Attach claims.sub so existing routes can use req.user.claims.sub unchanged
      done(null, { ...user, claims: { sub: user.id } });
    } catch (e) {
      done(e);
    }
  });

  app.use(passport.initialize());
  app.use(passport.session());

  console.log("[local-auth] Username/password auth active.");
}

export const isAuthenticated: RequestHandler = (req, res, next) => {
  if (req.isAuthenticated()) return next();
  return res.status(401).json({ message: "Unauthorized" });
};
