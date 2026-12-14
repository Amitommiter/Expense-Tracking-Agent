import { GoogleGenAI, Type } from "@google/genai";
import { SupabaseClient } from "@supabase/supabase-js";
import { Ratelimit } from "@upstash/ratelimit";
import { Router, Response } from "express";
import { redis, hasUpstashEnv } from "../lib/redis";
import { AuthenticatedRequest, requireAuth } from "./Authentication";
import {
  addExpenses,
  CategoryType,
  createUserSupabase,
  ExpenseRecord,
  ExpenseSource,
  getMerchantRules,
  getTodayDate,
  isValidCategory,
  MerchantRule,
  NewExpenseInput,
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
      return res.status(500).json({ error: "Failed to parse and save expenses." });
    }
  }
);
