import crypto from "crypto";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { Router, Response } from "express";
import { AuthenticatedRequest, requireAuth } from "./Authentication";

export type CategoryType =
  | "Housing"
  | "Groceries"
  | "Transport"
  | "Health"
  | "Loans"
  | "others";

export type ExpenseSource = "web" | "csv" | "telegram";

export const VALID_CATEGORIES: CategoryType[] = [
  "Housing",
  "Groceries",
  "Transport",
  "Health",
  "Loans",
  "others",
];

export interface ExpenseRecord {
  id: string;
  user_id: string;
  item: string;
  price: number;
  category: CategoryType;
  expense_date: string;
  notes?: string | null;
  source: ExpenseSource;
  confidence: number;
  dedupe_hash?: string | null;
  created_at: string;
}

export interface NewExpenseInput {
  item: string;
  price: number;
  category: CategoryType;
  expense_date?: string;
  notes?: string;
  source?: ExpenseSource;
  confidence?: number;
}

export interface MerchantRule {
  id: string;
  user_id: string;
  keyword: string;
  category: CategoryType;
  created_at: string;
}

export interface CategoryBreakdown {
  category: CategoryType;
  total: number;
  percent: number;
}

const supabaseUrl =
  process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "";
const supabasePublishableKey =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  "";
const supabaseServiceKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  "";

// Creates a Supabase client using the user's JWT so RLS keeps every user's data separate
export function createUserSupabase(accessToken: string): SupabaseClient {
  return createClient(supabaseUrl, supabasePublishableKey, {
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

// Used later by Telegram webhook (where there is no browser JWT)
export function createAdminSupabase(): SupabaseClient | null {
  if (!supabaseUrl || !supabaseServiceKey) {
    return null;
  }
  return createClient(supabaseUrl, supabaseServiceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

export function isValidCategory(value: string): value is CategoryType {
  return VALID_CATEGORIES.includes(value as CategoryType);
}

export function getTodayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

// Same hash for the same user + date + price + item, so re-uploading a CSV will not duplicate rows
export function makeDedupeHash(
  userId: string,
  item: string,
  price: number,
  expenseDate: string
): string {
  let cleanItem = item.trim().toLowerCase();
  let cleanPrice = Number(price).toFixed(2);
  let raw = `${userId}|${expenseDate}|${cleanPrice}|${cleanItem}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function getMonthDateRange(month: string): { start: string; end: string } | null {
  let match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) {
    return null;
  }
  let year = Number(match[1]);
  let monthNumber = Number(match[2]);
  if (monthNumber < 1 || monthNumber > 12) {
    return null;
  }
  let start = `${match[1]}-${match[2]}-01`;
  let nextYear = monthNumber === 12 ? year + 1 : year;
  let nextMonth = monthNumber === 12 ? 1 : monthNumber + 1;
  let end = `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
  return { start, end };
}

// ---------------- Deterministic Math (never let the LLM do math) ----------------

export function totalExpense(expenses: ExpenseRecord[]): number {
  let ans: number = 0;
  expenses.forEach((item) => {
    ans += Number(item.price) || 0;
  });
  return Number(ans.toFixed(2));
}

export function categoryByTotal(
  expenses: ExpenseRecord[],
  search: CategoryType
): number {
  let mp = new Map<string, number>();
  expenses.forEach((i) => {
    let total = mp.get(i.category) ?? 0;
    mp.set(i.category, total + (Number(i.price) || 0));
  });
  return Number((mp.get(search) ?? 0).toFixed(2));
}

export function getAllCategoryTotals(
  expenses: ExpenseRecord[]
): CategoryBreakdown[] {
  let grandTotal = totalExpense(expenses);
  let mp = new Map<CategoryType, number>();

  VALID_CATEGORIES.forEach((cat) => {
    mp.set(cat, 0);
  });

  expenses.forEach((item) => {
    let current = mp.get(item.category) ?? 0;
    mp.set(item.category, current + (Number(item.price) || 0));
  });

  let breakdown: CategoryBreakdown[] = [];
  mp.forEach((total, category) => {
    let cleanTotal = Number(total.toFixed(2));
    let percent =
      grandTotal > 0 ? Number(((cleanTotal / grandTotal) * 100).toFixed(1)) : 0;
    breakdown.push({
      category,
      total: cleanTotal,
      percent,
    });
  });

  breakdown.sort((a, b) => b.total - a.total);
  return breakdown;
}

export function compareMonthlySpend(
  currentExpenses: ExpenseRecord[],
  previousExpenses: ExpenseRecord[]
): {
  currentTotal: number;
  previousTotal: number;
  difference: number;
  percentChange: number | null;
} {
  let currentTotal = totalExpense(currentExpenses);
  let previousTotal = totalExpense(previousExpenses);
  let difference = Number((currentTotal - previousTotal).toFixed(2));
  let percentChange =
    previousTotal > 0
      ? Number(((difference / previousTotal) * 100).toFixed(1))
      : null;

  return { currentTotal, previousTotal, difference, percentChange };
}

export function forecastMonthEnd(
  expenses: ExpenseRecord[],
  year: number,
  monthNumber: number
): {
  spentSoFar: number;
  dailyAverage: number;
  projectedTotal: number;
} {
  let spentSoFar = totalExpense(expenses);
  let daysInMonth = new Date(year, monthNumber, 0).getDate();
  let today = new Date();
  let isCurrentMonth =
    today.getFullYear() === year && today.getMonth() + 1 === monthNumber;
  let daysElapsed = isCurrentMonth ? Math.max(1, today.getDate()) : daysInMonth;

  let dailyAverage = Number((spentSoFar / daysElapsed).toFixed(2));
  let projectedTotal = Number((dailyAverage * daysInMonth).toFixed(2));

  return { spentSoFar, dailyAverage, projectedTotal };
}

// ---------------- Database Functions (Supabase Postgres) ----------------

export async function getExpenses(
  client: SupabaseClient,
  userId: string,
  month?: string
): Promise<ExpenseRecord[]> {
  let query = client
    .from("expenses")
    .select("*")
    .eq("user_id", userId)
    .order("expense_date", { ascending: false })
    .order("created_at", { ascending: false });

  if (month) {
    let range = getMonthDateRange(month);
    if (range) {
      query = query
        .gte("expense_date", range.start)
        .lt("expense_date", range.end);
    }
  }

  let { data, error } = await query;
  if (error) {
    throw new Error(`Failed to fetch expenses: ${error.message}`);
  }
  return (data ?? []) as ExpenseRecord[];
}

export async function addExpenses(
  client: SupabaseClient,
  userId: string,
  items: NewExpenseInput[]
): Promise<{ inserted: ExpenseRecord[]; skippedDuplicates: number }> {
  if (items.length === 0) {
    return { inserted: [], skippedDuplicates: 0 };
  }

  let rows = items.map((entry) => {
    let expenseDate = entry.expense_date || getTodayDate();
    let price = Number(entry.price);
    let item = entry.item.trim();
    return {
      user_id: userId,
      item,
      price,
      category: entry.category,
      expense_date: expenseDate,
      notes: entry.notes?.trim() || null,
      source: entry.source ?? "web",
      confidence: entry.confidence ?? 1,
      dedupe_hash: makeDedupeHash(userId, item, price, expenseDate),
    };
  });

  let hashes = rows.map((r) => r.dedupe_hash);
  let { data: existingRows, error: lookupError } = await client
    .from("expenses")
    .select("dedupe_hash")
    .eq("user_id", userId)
    .in("dedupe_hash", hashes);

  if (lookupError) {
    throw new Error(`Failed to check duplicate expenses: ${lookupError.message}`);
  }

  let existingSet = new Set(
    (existingRows ?? []).map((r) => r.dedupe_hash as string)
  );
  let newRows: typeof rows = [];
  rows.forEach((r) => {
    if (!existingSet.has(r.dedupe_hash)) {
      existingSet.add(r.dedupe_hash);
      newRows.push(r);
    }
  });
  let skippedDuplicates = rows.length - newRows.length;

  if (newRows.length === 0) {
    return { inserted: [], skippedDuplicates };
  }

  let { data, error } = await client
    .from("expenses")
    .insert(newRows)
    .select("*");

  if (error) {
    throw new Error(`Failed to save expenses: ${error.message}`);
  }

  let inserted = (data ?? []) as ExpenseRecord[];
  return { inserted, skippedDuplicates };
}

export async function updateExpenseCategory(
  client: SupabaseClient,
  userId: string,
  expenseId: string,
  category: CategoryType
): Promise<ExpenseRecord | null> {
  let { data, error } = await client
    .from("expenses")
    .update({ category, confidence: 1 })
    .eq("id", expenseId)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to update expense: ${error.message}`);
  }
  return (data as ExpenseRecord | null) ?? null;
}

export async function deleteExpense(
  client: SupabaseClient,
  userId: string,
  expenseId: string
): Promise<boolean> {
  let { data, error } = await client
    .from("expenses")
    .delete()
    .eq("id", expenseId)
    .eq("user_id", userId)
    .select("id");

  if (error) {
    throw new Error(`Failed to delete expense: ${error.message}`);
  }
  return Array.isArray(data) && data.length > 0;
}

export async function getMerchantRules(
  client: SupabaseClient,
  userId: string
): Promise<MerchantRule[]> {
  let { data, error } = await client
    .from("merchant_rules")
    .select("*")
    .eq("user_id", userId);

  if (error) {
    throw new Error(`Failed to fetch merchant rules: ${error.message}`);
  }
  return (data ?? []) as MerchantRule[];
}

export async function saveMerchantRule(
  client: SupabaseClient,
  userId: string,
  keyword: string,
  category: CategoryType
): Promise<void> {
  let cleanKeyword = keyword.trim().toLowerCase();
  if (!cleanKeyword) {
    return;
  }

  let { error } = await client.from("merchant_rules").upsert(
    {
      user_id: userId,
      keyword: cleanKeyword,
      category,
    },
    { onConflict: "user_id,keyword" }
  );

  if (error) {
    throw new Error(`Failed to save merchant rule: ${error.message}`);
  }
}

// ---------------- Express Routes (/api/expenses) ----------------

export const expenseRouter: Router = Router();

expenseRouter.get(
  "/api/expenses",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let userId = req.userId!;
      let client = createUserSupabase(req.accessToken!);
      let month =
        typeof req.query.month === "string" ? req.query.month : undefined;

      let expenses = await getExpenses(client, userId, month);
      let total = totalExpense(expenses);
      let breakdown = getAllCategoryTotals(expenses);

      return res.status(200).json({
        userId,
        email: req.userEmail,
        total,
        breakdown,
        expenses,
      });
    } catch (err) {
      console.error("GET /api/expenses error:", err);
      return res.status(500).json({ error: "Failed to load expenses." });
    }
  }
);

expenseRouter.post(
  "/api/expenses",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let userId = req.userId!;
      let client = createUserSupabase(req.accessToken!);

      let item = typeof req.body?.item === "string" ? req.body.item.trim() : "";
      let price = Number(req.body?.price);
      let category =
        typeof req.body?.category === "string" ? req.body.category : "";
      let expenseDate =
        typeof req.body?.expense_date === "string"
          ? req.body.expense_date
          : undefined;
      let notes =
        typeof req.body?.notes === "string" ? req.body.notes : undefined;

      if (!item) {
        return res.status(400).json({ error: "Item is required." });
      }
      if (Number.isNaN(price) || price < 0) {
        return res
          .status(400)
          .json({ error: "Price must be a valid non-negative number." });
      }
      if (!isValidCategory(category)) {
        return res.status(400).json({
          error: `Category must be one of: ${VALID_CATEGORIES.join(", ")}`,
        });
      }

      let result = await addExpenses(client, userId, [
        {
          item,
          price,
          category,
          expense_date: expenseDate,
          notes,
          source: "web",
        },
      ]);

      return res.status(201).json(result);
    } catch (err) {
      console.error("POST /api/expenses error:", err);
      return res.status(500).json({ error: "Failed to save expense." });
    }
  }
);

expenseRouter.patch(
  "/api/expenses/:id",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let userId = req.userId!;
      let client = createUserSupabase(req.accessToken!);
      let expenseId = String(req.params.id);
      let category =
        typeof req.body?.category === "string" ? req.body.category : "";
      let saveRule = Boolean(req.body?.saveRule);

      if (!isValidCategory(category)) {
        return res.status(400).json({
          error: `Category must be one of: ${VALID_CATEGORIES.join(", ")}`,
        });
      }

      let updated = await updateExpenseCategory(
        client,
        userId,
        expenseId,
        category
      );
      if (!updated) {
        return res.status(404).json({ error: "Expense not found." });
      }

      // If the user corrected a category, remember this item keyword for next time
      if (saveRule) {
        await saveMerchantRule(client, userId, updated.item, category);
      }

      return res.status(200).json({ expense: updated });
    } catch (err) {
      console.error("PATCH /api/expenses/:id error:", err);
      return res.status(500).json({ error: "Failed to update expense." });
    }
  }
);

expenseRouter.delete(
  "/api/expenses/:id",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let userId = req.userId!;
      let client = createUserSupabase(req.accessToken!);
      let expenseId = String(req.params.id);

      let deleted = await deleteExpense(client, userId, expenseId);
      if (!deleted) {
        return res.status(404).json({ error: "Expense not found." });
      }

      return res.status(200).json({ deleted: true });
    } catch (err) {
      console.error("DELETE /api/expenses/:id error:", err);
      return res.status(500).json({ error: "Failed to delete expense." });
    }
  }
);
