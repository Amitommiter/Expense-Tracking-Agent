import { Request, Response, NextFunction,Router } from "express";
import { createClient } from "@supabase/supabase-js";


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

const router: Router = Router();
router.get("/api/expenses", requireAuth, async (req: AuthenticatedRequest, res) => {
    const userId = req.userId!;
    const userExpenses: Array<{ id: string; title: string; amount: number }> = [];
    return res.status(200).json({
        userId,
        email: req.userEmail,
        expenses: userExpenses,
      });
});