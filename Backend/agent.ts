import {
  Content,
  FunctionDeclaration,
  GoogleGenAI,
  Part,
  Type,
} from "@google/genai";
import { SupabaseClient } from "@supabase/supabase-js";
import { Ratelimit } from "@upstash/ratelimit";
import { Router, Response } from "express";
import { redis, hasUpstashEnv } from "../lib/redis";
import { AuthenticatedRequest, requireAuth } from "./Authentication";
import {
  addExpenses,
  CategoryBreakdown,
  CategoryType,
  categoryByTotal,
  compareMonthlySpend,
  createUserSupabase,
  deleteExpense,
  ExpenseRecord,
  ExpenseSource,
  forecastMonthEnd,
  getAllCategoryTotals,
  getExpenses,
  getMerchantRules,
  getTodayDate,
  isValidCategory,
  MerchantRule,
  NewExpenseInput,
  saveMerchantRule,
  totalExpense,
  updateExpenseCategory,
  VALID_CATEGORIES,
} from "./expenses";

const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite";
const ai = new GoogleGenAI({});

const MAX_TEXT_LENGTH = 8000;
const MAX_CSV_ROWS = 100;
const DAILY_AI_LIMIT = 30;
const DAY_SECONDS = 86400;

export interface ParsedExpenseDraft {
  item: string;
  price: number;
  category: CategoryType;
  expense_date: string;
  notes?: string;
  confidence: number;
}

export interface IngestResult {
  inserted: ExpenseRecord[];
  skippedDuplicates: number;
  needsReview: ExpenseRecord[];
  usedLlm: boolean;
  quotaRemaining: number | null;
}

// ---------------- Per-User Daily AI Quota (Upstash Redis + Memory Fallback) ----------------

const aiQuotaLimiter =
  hasUpstashEnv && redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.fixedWindow(DAILY_AI_LIMIT, `${DAY_SECONDS} s`),
        prefix: "ratelimit:ai_daily",
      })
    : null;

const memoryAiUsage = new Map<string, { count: number; expiresAt: number }>();

export async function checkAiQuota(userId: string): Promise<{
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}> {
  if (aiQuotaLimiter) {
    let result = await aiQuotaLimiter.limit(userId);
    let retryAfterSeconds = Math.max(
      1,
      Math.ceil((result.reset - Date.now()) / 1000)
    );
    return {
      allowed: result.success,
      remaining: result.remaining,
      retryAfterSeconds,
    };
  }

  let now = Date.now();
  let existing = memoryAiUsage.get(userId);
  if (!existing || existing.expiresAt <= now) {
    memoryAiUsage.set(userId, {
      count: 1,
      expiresAt: now + DAY_SECONDS * 1000,
    });
    return {
      allowed: true,
      remaining: DAILY_AI_LIMIT - 1,
      retryAfterSeconds: DAY_SECONDS,
    };
  }

  if (existing.count >= DAILY_AI_LIMIT) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
    };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, DAILY_AI_LIMIT - existing.count),
    retryAfterSeconds: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
  };
}

// ---------------- Hybrid Rules (User Rules First, Then Built-in Keywords) ----------------

const KEYWORD_CATEGORY_RULES: Array<{ keywords: string[]; category: CategoryType }> = [
  {
    category: "Housing",
    keywords: ["rent", "electricity", "water bill", "wifi", "broadband", "maintenance", "pg ", "hostel", "gas bill"],
  },
  {
    category: "Groceries",
    keywords: ["swiggy", "zomato", "blinkit", "zepto", "instamart", "bigbasket", "grocery", "groceries", "dmart", "milk", "vegetables", "fruits", "supermarket"],
  },
  {
    category: "Transport",
    keywords: ["uber", "ola", "rapido", "cab", "auto", "metro", "bus", "train", "irctc", "petrol", "diesel", "fuel", "parking", "toll"],
  },
  {
    category: "Health",
    keywords: ["pharmacy", "medical", "medicine", "doctor", "hospital", "clinic", "apollo", "pharmeasy", "1mg", "lab test", "dentist"],
  },
  {
    category: "Loans",
    keywords: ["emi", "loan", "credit card bill", "repayment", "installment", "mortgage"],
  },
];

export function guessCategoryFromRules(
  text: string,
  userRules: MerchantRule[]
): CategoryType | null {
  let lower = text.trim().toLowerCase();
  if (!lower) {
    return null;
  }

  // 1. User's own saved corrections always win
  for (let rule of userRules) {
    if (lower.includes(rule.keyword.toLowerCase())) {
      return rule.category;
    }
  }

  // 2. Built-in common keywords (0 LLM cost)
  for (let group of KEYWORD_CATEGORY_RULES) {
    for (let kw of group.keywords) {
      if (lower.includes(kw)) {
        return group.category;
      }
    }
  }

  return null;
}

// ---------------- Gemini Structured Extraction ----------------

function cleanDateString(raw?: string): string {
  if (!raw) {
    return getTodayDate();
  }
  let trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  return getTodayDate();
}

function clampConfidence(value: unknown): number {
  let num = Number(value);
  if (Number.isNaN(num)) {
    return 0.8;
  }
  if (num < 0) return 0;
  if (num > 1) return 1;
  return Number(num.toFixed(2));
}

export async function extractExpensesWithGemini(
  rawText: string,
  userRules: MerchantRule[]
): Promise<ParsedExpenseDraft[]> {
  let today = getTodayDate();
  let prompt = [
    `Today's date is ${today}.`,
    `Extract all personal spending/expense transactions from the input below.`,
    `Ignore non-expense credits, salary deposits, account balances, OTPs, and self-transfers.`,
    `For each expense return:`,
    `- item: short clean merchant or item name`,
    `- price: positive number (just the amount)`,
    `- category: strictly one of Housing, Groceries, Transport, Health, Loans, others`,
    `- expense_date: YYYY-MM-DD (use ${today} if no date is mentioned)`,
    `- notes: optional short note`,
    `- confidence: number between 0 and 1 (use < 0.75 if category is a guess)`,
    ``,
    `Input:`,
    rawText,
  ].join("\n");

  let response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          expenses: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                item: { type: Type.STRING },
                price: { type: Type.NUMBER },
                category: { type: Type.STRING },
                expense_date: { type: Type.STRING },
                notes: { type: Type.STRING },
                confidence: { type: Type.NUMBER },
              },
              required: ["item", "price", "category", "expense_date", "confidence"],
            },
          },
        },
        required: ["expenses"],
      },
    },
  });

  let textOutput = response.text ?? "{}";
  let parsed = JSON.parse(textOutput) as { expenses?: Array<Record<string, unknown>> };
  let rawList = Array.isArray(parsed.expenses) ? parsed.expenses : [];

  let cleaned: ParsedExpenseDraft[] = [];
  rawList.forEach((entry) => {
    let item = typeof entry.item === "string" ? entry.item.trim() : "";
    let price = Number(entry.price);
    if (!item || Number.isNaN(price) || price <= 0) {
      return;
    }

    let rawCategory = typeof entry.category === "string" ? entry.category : "others";
    let category: CategoryType = isValidCategory(rawCategory) ? rawCategory : "others";
    let confidence = clampConfidence(entry.confidence);

    // Override with user's learned rule / known keyword if available
    let ruleMatch = guessCategoryFromRules(item, userRules);
    if (ruleMatch) {
      category = ruleMatch;
      confidence = 1;
    }

    cleaned.push({
      item,
      price: Number(price.toFixed(2)),
      category,
      expense_date: cleanDateString(
        typeof entry.expense_date === "string" ? entry.expense_date : undefined
      ),
      notes: typeof entry.notes === "string" && entry.notes.trim() ? entry.notes.trim() : undefined,
      confidence,
    });
  });

  return cleaned;
}

// ---------------- Simple CSV Parser (Rules First, Gemini Only For Unknown Rows) ----------------

function splitCsvLine(line: string): string[] {
  let cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    let ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function findColumnIndex(headers: string[], candidates: string[]): number {
  for (let i = 0; i < headers.length; i++) {
    let h = headers[i].toLowerCase().replace(/[^a-z0-9]/g, "");
    for (let cand of candidates) {
      if (h.includes(cand)) {
        return i;
      }
    }
  }
  return -1;
}

function parseAmount(raw: string): number {
  let cleaned = raw.replace(/[^0-9.-]/g, "");
  let num = Number(cleaned);
  return Number.isNaN(num) ? 0 : num;
}

function parseCsvDate(raw: string): string {
  let trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  let dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(trimmed);
  if (dmy) {
    return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  }
  return getTodayDate();
}

export async function parseExpensesFromCsv(
  csvText: string,
  userRules: MerchantRule[],
  userId: string
): Promise<{
  drafts: ParsedExpenseDraft[];
  usedLlm: boolean;
  quotaRemaining: number | null;
}> {
  let lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return { drafts: [], usedLlm: false, quotaRemaining: null };
  }

  let headers = splitCsvLine(lines[0]);
  let dateIdx = findColumnIndex(headers, ["date"]);
  let itemIdx = findColumnIndex(headers, [
    "item",
    "description",
    "narration",
    "particular",
    "merchant",
    "remark",
    "title",
  ]);
  let debitIdx = findColumnIndex(headers, ["debit", "withdrawal", "spent"]);
  let amountIdx = findColumnIndex(headers, ["amount", "price", "value"]);
  let categoryIdx = findColumnIndex(headers, ["category"]);

  if (itemIdx === -1 || (debitIdx === -1 && amountIdx === -1)) {
    // Fallback if CSV headers are unusual: let Gemini parse the lines
    let quota = await checkAiQuota(userId);
    if (!quota.allowed) {
      throw new QuotaExceededError(quota.retryAfterSeconds);
    }
    let limitedText = lines.slice(0, MAX_CSV_ROWS + 1).join("\n");
    let drafts = await extractExpensesWithGemini(limitedText, userRules);
    return { drafts, usedLlm: true, quotaRemaining: quota.remaining };
  }

  let drafts: ParsedExpenseDraft[] = [];
  let unknownLines: string[] = [];

  let rowLimit = Math.min(lines.length, MAX_CSV_ROWS + 1);
  for (let i = 1; i < rowLimit; i++) {
    let cols = splitCsvLine(lines[i]);
    let item = cols[itemIdx] ?? "";
    if (!item) {
      continue;
    }

    let rawAmount = debitIdx !== -1 ? cols[debitIdx] ?? "" : cols[amountIdx] ?? "";
    let price = Math.abs(parseAmount(rawAmount));
    if (price <= 0) {
      continue;
    }

    let expenseDate = dateIdx !== -1 ? parseCsvDate(cols[dateIdx] ?? "") : getTodayDate();
    let csvCategory = categoryIdx !== -1 ? cols[categoryIdx] ?? "" : "";

    if (isValidCategory(csvCategory)) {
      drafts.push({
        item,
        price: Number(price.toFixed(2)),
        category: csvCategory,
        expense_date: expenseDate,
        confidence: 1,
      });
      continue;
    }

    // Try fast local rule first (0 LLM tokens)
    let ruleCategory = guessCategoryFromRules(item, userRules);
    if (ruleCategory) {
      drafts.push({
        item,
        price: Number(price.toFixed(2)),
        category: ruleCategory,
        expense_date: expenseDate,
        confidence: 0.95,
      });
    } else {
      unknownLines.push(`${expenseDate} | ${item} | ${price}`);
    }
  }

  let usedLlm = false;
  let quotaRemaining: number | null = null;
  if (unknownLines.length > 0) {
    let quota = await checkAiQuota(userId);
    if (!quota.allowed) {
      throw new QuotaExceededError(quota.retryAfterSeconds);
    }
    quotaRemaining = quota.remaining;
    usedLlm = true;
    let llmDrafts = await extractExpensesWithGemini(
      unknownLines.join("\n"),
      userRules
    );
    llmDrafts.forEach((d) => drafts.push(d));
  }

  return { drafts, usedLlm, quotaRemaining };
}

// ---------------- Main Ingestion Function (Used by Website & Telegram) ----------------

export async function ingestExpenses(params: {
  client: SupabaseClient;
  userId: string;
  text?: string;
  csv?: string;
  source?: ExpenseSource;
}): Promise<IngestResult> {
  let { client, userId, text, csv, source } = params;
  let userRules = await getMerchantRules(client, userId);

  let drafts: ParsedExpenseDraft[] = [];
  let usedLlm = false;
  let quotaRemaining: number | null = null;

  if (csv && csv.trim()) {
    let csvResult = await parseExpensesFromCsv(csv, userRules, userId);
    drafts = csvResult.drafts;
    usedLlm = csvResult.usedLlm;
    quotaRemaining = csvResult.quotaRemaining;
  } else if (text && text.trim()) {
    let trimmed = text.trim().slice(0, MAX_TEXT_LENGTH);
    let quota = await checkAiQuota(userId);
    if (!quota.allowed) {
      throw new QuotaExceededError(quota.retryAfterSeconds);
    }
    quotaRemaining = quota.remaining;

    drafts = await extractExpensesWithGemini(trimmed, userRules);
    usedLlm = true;
  }

  let finalSource: ExpenseSource = source ?? (csv ? "csv" : "web");
  let toInsert: NewExpenseInput[] = drafts.map((d) => ({
    item: d.item,
    price: d.price,
    category: d.category,
    expense_date: d.expense_date,
    notes: d.notes,
    source: finalSource,
    confidence: d.confidence,
  }));

  let saved = await addExpenses(client, userId, toInsert);
  let needsReview = saved.inserted.filter((item) => item.confidence < 0.75);

  return {
    inserted: saved.inserted,
    skippedDuplicates: saved.skippedDuplicates,
    needsReview,
    usedLlm,
    quotaRemaining,
  };
}

export class QuotaExceededError extends Error {
  retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(`Daily AI limit reached. Try again in ${retryAfterSeconds}s.`);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// ---------------- Express Route (POST /api/expenses/ingest) ----------------

export const agentRouter: Router = Router();

agentRouter.post(
  "/api/expenses/ingest",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let userId = req.userId!;
      let client = createUserSupabase(req.accessToken!);

      let text = typeof req.body?.text === "string" ? req.body.text : undefined;
      let csv = typeof req.body?.csv === "string" ? req.body.csv : undefined;

      if ((!text || !text.trim()) && (!csv || !csv.trim())) {
        return res
          .status(400)
          .json({ error: "Provide either text or csv to ingest expenses." });
      }

      let result = await ingestExpenses({
        client,
        userId,
        text,
        csv,
        source: csv ? "csv" : "web",
      });

      if (result.quotaRemaining !== null) {
        res.setHeader("X-AI-Quota-Remaining", String(result.quotaRemaining));
      }

      return res.status(201).json(result);
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        res.setHeader("Retry-After", String(err.retryAfterSeconds));
        return res.status(429).json({ error: err.message });
      }
      console.error("POST /api/expenses/ingest error:", err);
      let message =
        err instanceof Error ? err.message : "Failed to parse and save expenses.";
      return res.status(500).json({ error: message });
    }
  }
);

// ---------------- Deterministic Insights Engine (0 LLM tokens) ----------------

function getMonthParts(monthParam?: string): {
  monthKey: string;
  previousMonthKey: string;
  year: number;
  monthNumber: number;
} {
  let now = new Date();
  let year = now.getFullYear();
  let monthNumber = now.getMonth() + 1;

  if (monthParam && /^(\d{4})-(\d{2})$/.test(monthParam)) {
    let parts = monthParam.split("-");
    let parsedYear = Number(parts[0]);
    let parsedMonth = Number(parts[1]);
    if (parsedMonth >= 1 && parsedMonth <= 12) {
      year = parsedYear;
      monthNumber = parsedMonth;
    }
  }

  let prevDate = new Date(year, monthNumber - 2, 1);
  let monthKey = `${year}-${String(monthNumber).padStart(2, "0")}`;
  let previousMonthKey = `${prevDate.getFullYear()}-${String(
    prevDate.getMonth() + 1
  ).padStart(2, "0")}`;

  return { monthKey, previousMonthKey, year, monthNumber };
}

export function buildSpendingInsights(params: {
  monthKey: string;
  previousMonthKey: string;
  year: number;
  monthNumber: number;
  currentExpenses: ExpenseRecord[];
  previousExpenses: ExpenseRecord[];
}): {
  month: string;
  previousMonth: string;
  total: number;
  count: number;
  breakdown: CategoryBreakdown[];
  comparison: ReturnType<typeof compareMonthlySpend>;
  forecast: ReturnType<typeof forecastMonthEnd>;
  needsReviewCount: number;
  insights: string[];
} {
  let {
    monthKey,
    previousMonthKey,
    year,
    monthNumber,
    currentExpenses,
    previousExpenses,
  } = params;

  let breakdown = getAllCategoryTotals(currentExpenses);
  let comparison = compareMonthlySpend(currentExpenses, previousExpenses);
  let forecast = forecastMonthEnd(currentExpenses, year, monthNumber);
  let needsReviewCount = currentExpenses.filter(
    (e) => e.confidence < 0.75
  ).length;

  let insights: string[] = [];

  if (currentExpenses.length === 0) {
    insights.push(
      `No expenses logged for ${monthKey} yet. Paste text, upload a CSV, or message @OneSigmaBot on Telegram.`
    );
  } else {
    let topCat = breakdown[0];
    if (topCat && topCat.total > 0) {
      insights.push(
        `${topCat.category} is your #1 category at ${topCat.total} (${topCat.percent}% of spend).`
      );
    }

    if (comparison.percentChange !== null) {
      let direction = comparison.difference >= 0 ? "higher" : "lower";
      let absChange = Math.abs(comparison.percentChange);
      let absDiff = Math.abs(comparison.difference);
      insights.push(
        `Spending is ${absChange}% ${direction} than ${previousMonthKey} (${absDiff} difference).`
      );
    }

    let biggest = currentExpenses[0];
    currentExpenses.forEach((e) => {
      if (Number(e.price) > Number(biggest.price)) {
        biggest = e;
      }
    });
    insights.push(
      `Largest single expense: ${biggest.item} (${biggest.price}) on ${biggest.expense_date}.`
    );

    // Detect recurring merchants appearing 2+ times across current + previous month
    let counts = new Map<string, { label: string; count: number; total: number }>();
    [...currentExpenses, ...previousExpenses].forEach((e) => {
      let key = e.item.trim().toLowerCase();
      let existing = counts.get(key);
      if (existing) {
        existing.count += 1;
        existing.total += Number(e.price) || 0;
      } else {
        counts.set(key, {
          label: e.item.trim(),
          count: 1,
          total: Number(e.price) || 0,
        });
      }
    });

    let recurringNames: string[] = [];
    counts.forEach((entry) => {
      if (entry.count >= 2) {
        recurringNames.push(`${entry.label} (${entry.count}x)`);
      }
    });
    if (recurringNames.length > 0) {
      insights.push(
        `Recurring charges spotted: ${recurringNames.slice(0, 3).join(", ")}.`
      );
    }
  }

  return {
    month: monthKey,
    previousMonth: previousMonthKey,
    total: comparison.currentTotal,
    count: currentExpenses.length,
    breakdown,
    comparison,
    forecast,
    needsReviewCount,
    insights,
  };
}

agentRouter.get(
  "/api/insights",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let userId = req.userId!;
      let client = createUserSupabase(req.accessToken!);
      let monthParam =
        typeof req.query.month === "string" ? req.query.month : undefined;
      let { monthKey, previousMonthKey, year, monthNumber } =
        getMonthParts(monthParam);

      let currentExpenses = await getExpenses(client, userId, monthKey);
      let previousExpenses = await getExpenses(client, userId, previousMonthKey);

      let summary = buildSpendingInsights({
        monthKey,
        previousMonthKey,
        year,
        monthNumber,
        currentExpenses,
        previousExpenses,
      });

      return res.status(200).json({
        ...summary,
        expenses: currentExpenses,
      });
    } catch (err) {
      console.error("GET /api/insights error:", err);
      return res.status(500).json({ error: "Failed to build spending insights." });
    }
  }
);

// ---------------- Grounded Tool-Calling Analyst (POST /api/ask) ----------------

const SPENDING_TOOLS: FunctionDeclaration[] = [
  {
    name: "log_expenses",
    description:
      "Save one or more personal expenses from user text or bank/UPI SMS alerts. Ignore salary/credits, balances, OTPs, and self-transfers.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        expenses: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              item: {
                type: Type.STRING,
                description: "Short clean merchant or item name",
              },
              price: {
                type: Type.NUMBER,
                description: "Positive numeric amount",
              },
              category: {
                type: Type.STRING,
                description: `Strictly one of: ${VALID_CATEGORIES.join(", ")}`,
              },
              expense_date: {
                type: Type.STRING,
                description: "Date in YYYY-MM-DD format (use today if omitted)",
              },
              notes: {
                type: Type.STRING,
                description: "Optional short note",
              },
              confidence: {
                type: Type.NUMBER,
                description: "0 to 1 (< 0.75 if category is a guess)",
              },
            },
            required: ["item", "price", "category", "expense_date", "confidence"],
          },
        },
      },
      required: ["expenses"],
    },
  },
  {
    name: "get_spending_insights",
    description:
      "Get complete monthly spending insights: total, month-over-month comparison, forecast, category breakdown, biggest expense, and recurring charges.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        month: {
          type: Type.STRING,
          description: "Month in YYYY-MM format, e.g. 2026-12",
        },
      },
      required: ["month"],
    },
  },
  {
    name: "get_month_summary",
    description:
      "Get total spending, category breakdown, daily average, and projected month-end spend for a YYYY-MM month.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        month: {
          type: Type.STRING,
          description: "Month in YYYY-MM format, e.g. 2026-12",
        },
      },
      required: ["month"],
    },
  },
  {
    name: "compare_two_months",
    description:
      "Compare total and category spending between two YYYY-MM months.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        month_a: { type: Type.STRING, description: "Current/target month YYYY-MM" },
        month_b: { type: Type.STRING, description: "Baseline month YYYY-MM" },
      },
      required: ["month_a", "month_b"],
    },
  },
  {
    name: "list_expenses",
    description:
      "List actual saved expense items for a YYYY-MM month, optionally filtered by category.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        month: { type: Type.STRING, description: "Month in YYYY-MM format" },
        category: {
          type: Type.STRING,
          description: `Optional category: ${VALID_CATEGORIES.join(", ")}`,
        },
      },
      required: ["month"],
    },
  },
  {
    name: "simulate_category_cut",
    description:
      "Calculate exact monthly savings if a user reduces spending in a category by a given percentage.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        month: { type: Type.STRING, description: "Month in YYYY-MM format" },
        category: {
          type: Type.STRING,
          description: `Category: ${VALID_CATEGORIES.join(", ")}`,
        },
        reduction_percent: {
          type: Type.NUMBER,
          description: "Percentage reduction between 1 and 100",
        },
      },
      required: ["month", "category", "reduction_percent"],
    },
  },
  {
    name: "update_expense_category",
    description:
      "Update the category of an existing expense by ID and optionally remember the merchant rule.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        expense_id: { type: Type.STRING, description: "Expense UUID" },
        category: {
          type: Type.STRING,
          description: `New category: ${VALID_CATEGORIES.join(", ")}`,
        },
        save_rule: {
          type: Type.BOOLEAN,
          description: "Whether to remember this merchant rule (default true)",
        },
      },
      required: ["expense_id", "category"],
    },
  },
  {
    name: "delete_expense",
    description: "Delete an existing expense by ID.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        expense_id: { type: Type.STRING, description: "Expense UUID" },
      },
      required: ["expense_id"],
    },
  },
];

interface AgentRunContext {
  loggedExpenses: ExpenseRecord[];
  listedExpenses: ExpenseRecord[];
  skippedDuplicates: number;
}

async function runSpendingTool(
  client: SupabaseClient,
  userId: string,
  name: string,
  args: Record<string, unknown>,
  ctx: AgentRunContext,
  defaultMonth?: string
): Promise<Record<string, unknown>> {
  if (name === "log_expenses") {
    let rawList = Array.isArray(args.expenses) ? args.expenses : [];
    let userRules = await getMerchantRules(client, userId);

    let toInsert: NewExpenseInput[] = [];
    for (let entry of rawList) {
      if (!entry || typeof entry !== "object") continue;
      let rec = entry as Record<string, unknown>;
      let item = typeof rec.item === "string" ? rec.item.trim() : "";
      let price = Number(rec.price);
      if (!item || Number.isNaN(price) || price <= 0) continue;

      let rawCat = typeof rec.category === "string" ? rec.category : "others";
      let category: CategoryType = isValidCategory(rawCat) ? rawCat : "others";
      let confidence = clampConfidence(rec.confidence);

      let ruleMatch = guessCategoryFromRules(item, userRules);
      if (ruleMatch) {
        category = ruleMatch;
        confidence = 1;
      }

      toInsert.push({
        item,
        price: Number(price.toFixed(2)),
        category,
        expense_date: cleanDateString(
          typeof rec.expense_date === "string" ? rec.expense_date : undefined
        ),
        notes:
          typeof rec.notes === "string" && rec.notes.trim()
            ? rec.notes.trim()
            : undefined,
        source: "web",
        confidence,
      });
    }

    let saved = await addExpenses(client, userId, toInsert);
    ctx.loggedExpenses.push(...saved.inserted);
    ctx.skippedDuplicates += saved.skippedDuplicates;

    let parts = getMonthParts(defaultMonth);
    let monthExpenses = await getExpenses(client, userId, parts.monthKey);

    return {
      insertedCount: saved.inserted.length,
      skippedDuplicates: saved.skippedDuplicates,
      needsReviewCount: saved.inserted.filter((e) => e.confidence < 0.75).length,
      inserted: saved.inserted.map((e) => ({
        id: e.id,
        item: e.item,
        price: e.price,
        category: e.category,
        expense_date: e.expense_date,
        confidence: e.confidence,
      })),
      month: parts.monthKey,
      monthTotal: totalExpense(monthExpenses),
    };
  }

  if (name === "get_spending_insights") {
    let month = typeof args.month === "string" ? args.month : defaultMonth;
    let parts = getMonthParts(month);
    let currentExpenses = await getExpenses(client, userId, parts.monthKey);
    let previousExpenses = await getExpenses(
      client,
      userId,
      parts.previousMonthKey
    );
    return buildSpendingInsights({
      monthKey: parts.monthKey,
      previousMonthKey: parts.previousMonthKey,
      year: parts.year,
      monthNumber: parts.monthNumber,
      currentExpenses,
      previousExpenses,
    });
  }

  if (name === "get_month_summary") {
    let month = typeof args.month === "string" ? args.month : defaultMonth;
    let parts = getMonthParts(month);
    let expenses = await getExpenses(client, userId, parts.monthKey);
    return {
      month: parts.monthKey,
      count: expenses.length,
      total: totalExpense(expenses),
      breakdown: getAllCategoryTotals(expenses),
      forecast: forecastMonthEnd(expenses, parts.year, parts.monthNumber),
    };
  }

  if (name === "compare_two_months") {
    let a = getMonthParts(typeof args.month_a === "string" ? args.month_a : undefined);
    let b = getMonthParts(typeof args.month_b === "string" ? args.month_b : undefined);
    let expA = await getExpenses(client, userId, a.monthKey);
    let expB = await getExpenses(client, userId, b.monthKey);
    return {
      month_a: a.monthKey,
      month_b: b.monthKey,
      comparison: compareMonthlySpend(expA, expB),
      breakdown_a: getAllCategoryTotals(expA),
      breakdown_b: getAllCategoryTotals(expB),
    };
  }

  if (name === "list_expenses") {
    let parts = getMonthParts(typeof args.month === "string" ? args.month : defaultMonth);
    let expenses = await getExpenses(client, userId, parts.monthKey);
    let cat = typeof args.category === "string" ? args.category : "";
    if (isValidCategory(cat)) {
      expenses = expenses.filter((e) => e.category === cat);
    }
    let slice = expenses.slice(0, 40);
    ctx.listedExpenses = slice;
    return {
      month: parts.monthKey,
      count: expenses.length,
      items: slice.map((e) => ({
        id: e.id,
        item: e.item,
        price: e.price,
        category: e.category,
        expense_date: e.expense_date,
        source: e.source,
        confidence: e.confidence,
      })),
    };
  }

  if (name === "simulate_category_cut") {
    let parts = getMonthParts(typeof args.month === "string" ? args.month : defaultMonth);
    let cat = typeof args.category === "string" ? args.category : "others";
    let safeCat: CategoryType = isValidCategory(cat) ? cat : "others";
    let pct = Math.min(100, Math.max(1, Number(args.reduction_percent) || 10));

    let expenses = await getExpenses(client, userId, parts.monthKey);
    let currentMonthTotal = totalExpense(expenses);
    let catTotal = categoryByTotal(expenses, safeCat);
    let monthlySavings = Number(((catTotal * pct) / 100).toFixed(2));
    let newMonthTotal = Number((currentMonthTotal - monthlySavings).toFixed(2));

    return {
      month: parts.monthKey,
      category: safeCat,
      categoryTotal: catTotal,
      reductionPercent: pct,
      monthlySavings,
      newMonthTotal,
    };
  }

  if (name === "update_expense_category") {
    let expenseId = typeof args.expense_id === "string" ? args.expense_id : "";
    let rawCat = typeof args.category === "string" ? args.category : "";
    let saveRule = args.save_rule !== false;
    if (!expenseId || !isValidCategory(rawCat)) {
      return { error: "Invalid expense_id or category." };
    }
    let updated = await updateExpenseCategory(client, userId, expenseId, rawCat);
    if (!updated) {
      return { error: "Expense not found." };
    }
    if (saveRule) {
      await saveMerchantRule(client, userId, updated.item, rawCat);
    }
    return { updated, savedRule: saveRule };
  }

  if (name === "delete_expense") {
    let expenseId = typeof args.expense_id === "string" ? args.expense_id : "";
    if (!expenseId) {
      return { error: "Missing expense_id." };
    }
    let deleted = await deleteExpense(client, userId, expenseId);
    return { deleted, expense_id: expenseId };
  }

  return { error: `Unknown tool: ${name}` };
}

export interface ChatHistoryTurn {
  role: "user" | "model";
  text: string;
}

export async function askSpendingAgent(params: {
  client: SupabaseClient;
  userId: string;
  question: string;
  month?: string;
  history?: ChatHistoryTurn[];
}): Promise<{
  answer: string;
  toolsUsed: string[];
  quotaRemaining: number;
  loggedExpenses: ExpenseRecord[];
  listedExpenses: ExpenseRecord[];
  skippedDuplicates: number;
}> {
  let { client, userId, question, month, history } = params;
  let quota = await checkAiQuota(userId);
  if (!quota.allowed) {
    throw new QuotaExceededError(quota.retryAfterSeconds);
  }

  let today = getTodayDate();
  let { monthKey, previousMonthKey } = getMonthParts(month);
  let systemInstruction = [
    `You are Expense Agent, a clean, helpful personal expense tracker and spending analyst.`,
    `Today's date is ${today}.`,
    `The user is currently viewing month ${monthKey} (previous month is ${previousMonthKey}).`,
    `When the user reports spending, purchases, bills, or pastes bank/UPI SMS alerts, call log_expenses to save them.`,
    `When the user asks about totals, breakdowns, comparisons, insights, expenses, or savings simulations, call the appropriate tools to read real data first.`,
    `Never invent amounts or do arithmetic yourself — rely strictly on tool outputs.`,
    `Keep replies clear, concise, and easy to read.`,
  ].join(" ");

  let contents: Content[] = [];
  if (Array.isArray(history)) {
    for (let turn of history.slice(-10)) {
      if (
        (turn.role === "user" || turn.role === "model") &&
        typeof turn.text === "string" &&
        turn.text.trim()
      ) {
        contents.push({
          role: turn.role,
          parts: [{ text: turn.text.trim().slice(0, 1500) }],
        });
      }
    }
  }
  contents.push({
    role: "user",
    parts: [{ text: question }],
  });

  let toolsUsed: string[] = [];
  let ctx: AgentRunContext = {
    loggedExpenses: [],
    listedExpenses: [],
    skippedDuplicates: 0,
  };

  for (let step = 0; step < 4; step++) {
    let response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents,
      config: {
        systemInstruction,
        tools: [{ functionDeclarations: SPENDING_TOOLS }],
      },
    });

    let calls = response.functionCalls;
    if (!calls || calls.length === 0) {
      return {
        answer: (response.text ?? "").trim() || "No answer generated.",
        toolsUsed,
        quotaRemaining: quota.remaining,
        loggedExpenses: ctx.loggedExpenses,
        listedExpenses: ctx.listedExpenses,
        skippedDuplicates: ctx.skippedDuplicates,
      };
    }

    let modelContent = response.candidates?.[0]?.content;
    if (modelContent) {
      contents.push(modelContent);
    }

    let responseParts: Part[] = [];
    for (let call of calls) {
      let toolName = call.name || "";
      if (!toolName) {
        continue;
      }
      toolsUsed.push(toolName);
      let args = (call.args ?? {}) as Record<string, unknown>;
      let toolResult = await runSpendingTool(
        client,
        userId,
        toolName,
        args,
        ctx,
        monthKey
      );
      responseParts.push({
        functionResponse: {
          name: toolName,
          response: toolResult,
        },
      });
    }

    contents.push({
      role: "user",
      parts: responseParts,
    });
  }

  return {
    answer: "I checked your data, please try asking a more specific question.",
    toolsUsed,
    quotaRemaining: quota.remaining,
    loggedExpenses: ctx.loggedExpenses,
    listedExpenses: ctx.listedExpenses,
    skippedDuplicates: ctx.skippedDuplicates,
  };
}

agentRouter.post(
  "/api/ask",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let userId = req.userId!;
      let client = createUserSupabase(req.accessToken!);
      let question =
        typeof req.body?.question === "string" ? req.body.question.trim() : "";
      let month =
        typeof req.body?.month === "string" ? req.body.month : undefined;
      let history = Array.isArray(req.body?.history)
        ? (req.body.history as ChatHistoryTurn[])
        : undefined;

      if (!question) {
        return res.status(400).json({ error: "Question cannot be empty." });
      }

      let result = await askSpendingAgent({
        client,
        userId,
        question: question.slice(0, MAX_TEXT_LENGTH),
        month,
        history,
      });

      res.setHeader("X-AI-Quota-Remaining", String(result.quotaRemaining));
      return res.status(200).json(result);
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        res.setHeader("Retry-After", String(err.retryAfterSeconds));
        return res.status(429).json({ error: err.message });
      }
      console.error("POST /api/ask error:", err);
      return res.status(500).json({ error: "Failed to answer question." });
    }
  }
);
