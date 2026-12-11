import { Request, Response, NextFunction, Router } from "express";
import { createClient } from "@supabase/supabase-js";
import { createClient as createRedisClient } from "redis";


const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabasePublishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

if (!supabaseUrl || !supabasePublishableKey) {
  throw new Error(
    "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"
  );
}
const supabaseAuthClient = createClient(supabaseUrl, supabasePublishableKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});
export interface AuthenticatedRequest extends Request {
  userId?: string;
  userEmail?: string;
}
export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Missing or invalid Bearer token" });
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      return res.status(401).json({ error: "Empty Bearer token" });
    }
    const { data, error } = await supabaseAuthClient.auth.getUser(token);
    if (error || !data.user) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
    req.userId = data.user.id;
    req.userEmail = data.user.email;
    return next();
  } catch (err) {
    console.error("Auth middleware error:", err);
    return res.status(500).json({ error: "Authentication check failed" });
  }
}

const SIGNUP_WINDOW_SECONDS = 60;
const SIGNUP_MAX_REQUESTS = 5;

const redisUrl = process.env.REDIS_URL;
const redisClient = redisUrl ? createRedisClient({ url: redisUrl }) : null;

if (redisClient) {
  redisClient.on("error", (err) => {
    console.error("Redis client error:", err);
  });
  redisClient.connect().catch((err) => {
    console.error("Failed to connect to Redis:", err);
  });
} else {
  console.warn(
    "REDIS_URL is not set — signupRateLimiter will use in-memory fixed-window fallback until REDIS_URL is configured."
  );
}

const memoryWindows = new Map<string, { count: number; expiresAt: number }>();

async function incrementFixedWindow(key: string): Promise<number> {
  if (redisClient?.isReady) {
    const count = await redisClient.incr(key);
    if (count === 1) {
      await redisClient.expire(key, SIGNUP_WINDOW_SECONDS);
    }
    return count;
  }

  const now = Date.now();
  for (const [k, entry] of memoryWindows) {
    if (entry.expiresAt <= now) {
      memoryWindows.delete(k);
    }
  }
  const existing = memoryWindows.get(key);
  if (!existing || existing.expiresAt <= now) {
    memoryWindows.set(key, {
      count: 1,
      expiresAt: now + SIGNUP_WINDOW_SECONDS * 1000,
    });
    return 1;
  }
  existing.count += 1;
  return existing.count;
}

export async function signupRateLimiter(
  req: Request,
  res: Response,
  next: NextFunction
) {
  try {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const nowSeconds = Math.floor(Date.now() / 1000);
    const windowId = Math.floor(nowSeconds / SIGNUP_WINDOW_SECONDS);
    const retryAfterSeconds =
      SIGNUP_WINDOW_SECONDS - (nowSeconds % SIGNUP_WINDOW_SECONDS);
    const key = `rate_limit:signup:${ip}:${windowId}`;

    const count = await incrementFixedWindow(key);
    const remaining = Math.max(0, SIGNUP_MAX_REQUESTS - count);

    res.setHeader("X-RateLimit-Limit", String(SIGNUP_MAX_REQUESTS));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader(
      "X-RateLimit-Reset",
      String((windowId + 1) * SIGNUP_WINDOW_SECONDS)
    );

    if (count > SIGNUP_MAX_REQUESTS) {
      res.setHeader("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({
        error: `Too many signup requests. Try again in ${retryAfterSeconds}s.`,
      });
    }

    return next();
  } catch (err) {
    console.error("Rate limiter error:", err);
    return next();
  }
}

export const authRouter: Router = Router();

authRouter.post(
  "/api/auth/signup",
  signupRateLimiter,
  async (req: Request, res: Response) => {
    try {
      const email =
        typeof req.body?.email === "string" ? req.body.email.trim() : "";
      const password =
        typeof req.body?.password === "string" ? req.body.password : "";
      const emailRedirectTo =
        typeof req.body?.emailRedirectTo === "string"
          ? req.body.emailRedirectTo
          : undefined;

      if (!email || !password) {
        return res
          .status(400)
          .json({ error: "Email and password are required." });
      }

      const { data: signInData, error: signInError } =
        await supabaseAuthClient.auth.signInWithPassword({
          email,
          password,
        });

      if (!signInError && signInData.session) {
        return res.status(200).json({
          session: signInData.session,
          message: "Signed in!",
        });
      }

      if (
        signInError &&
        signInError.message.toLowerCase().includes("email not confirmed")
      ) {
        return res.status(403).json({
          error:
            "Please verify your email using the confirmation link sent to your inbox.",
        });
      }

      const { data, error } = await supabaseAuthClient.auth.signUp({
        email,
        password,
        options: emailRedirectTo ? { emailRedirectTo } : undefined,
      });

      if (error) {
        return res.status(400).json({ error: `Sign-up failed: ${error.message}` });
      }

      if (data.session) {
        return res.status(200).json({
          session: data.session,
          message: "Signed up and logged in!",
        });
      }

      if (
        data.user &&
        Array.isArray(data.user.identities) &&
        data.user.identities.length === 0
      ) {
        return res.status(409).json({
          error:
            "Account already exists, but the password is incorrect (or use Continue With Google).",
        });
      }

      return res.status(201).json({
        session: null,
        message:
          "Account created! Check your email link to verify your account.",
      });
    } catch (err) {
      console.error("Signup route error:", err);
      return res.status(500).json({ error: "Authentication request failed." });
    }
  }
);

authRouter.get("/api/expenses", requireAuth, async (req: AuthenticatedRequest, res) => {
    const userId = req.userId!;
    const userExpenses: Array<{ id: string; title: string; amount: number }> = [];
    return res.status(200).json({
        userId,
        email: req.userEmail,
        expenses: userExpenses,
      });
});