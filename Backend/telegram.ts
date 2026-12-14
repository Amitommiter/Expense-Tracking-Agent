import crypto from "crypto";
import { Router, Request, Response } from "express";
import { SupabaseClient } from "@supabase/supabase-js";
import { AuthenticatedRequest, requireAuth } from "./Authentication";
import {
  compareMonthlySpend,
  createAdminSupabase,
  createUserSupabase,
  ExpenseRecord,
  forecastMonthEnd,
  getAllCategoryTotals,
  getExpenses,
  isValidCategory,
  saveMerchantRule,
  totalExpense,
  updateExpenseCategory,
  VALID_CATEGORIES,
} from "./expenses";
import { ingestExpenses, QuotaExceededError } from "./agent";

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME || "";
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || "";

interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
}

interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: TelegramUser;
  text?: string;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

// ---------------- Telegram Bot API Helpers ----------------

async function callTelegramApi(
  method: string,
  body: Record<string, unknown>
): Promise<void> {
  if (!TELEGRAM_BOT_TOKEN) {
    console.warn("TELEGRAM_BOT_TOKEN is not set; skipping Telegram API call.");
    return;
  }

  let res = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) {
    let errText = await res.text();
    console.error(`Telegram API ${method} failed (${res.status}):`, errText);
  }
}

async function sendTelegramMessage(
  chatId: number,
  text: string,
  inlineKeyboard?: Array<Array<{ text: string; callback_data: string }>>
): Promise<void> {
  let payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
  };
  if (inlineKeyboard) {
    payload.reply_markup = { inline_keyboard: inlineKeyboard };
  }
  await callTelegramApi("sendMessage", payload);
}

async function answerCallbackQuery(
  callbackQueryId: string,
  text?: string
): Promise<void> {
  await callTelegramApi("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text,
  });
}

// ---------------- Helpers ----------------

function getYearMonth(offsetMonths: number = 0): {
  monthKey: string;
  year: number;
  monthNumber: number;
} {
  let now = new Date();
  let date = new Date(now.getFullYear(), now.getMonth() + offsetMonths, 1);
  let year = date.getFullYear();
  let monthNumber = date.getMonth() + 1;
  let monthKey = `${year}-${String(monthNumber).padStart(2, "0")}`;
  return { monthKey, year, monthNumber };
}

async function getLinkedUserId(
  admin: SupabaseClient,
  chatId: number
): Promise<string | null> {
  let { data, error } = await admin
    .from("telegram_links")
    .select("user_id")
    .eq("telegram_chat_id", chatId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to look up Telegram link: ${error.message}`);
  }
  return data?.user_id ?? null;
}

async function handleLinkCodeCommand(
  admin: SupabaseClient,
  chatId: number,
  username: string | undefined,
  code: string
): Promise<void> {
  let { data: linkRow, error } = await admin
    .from("telegram_link_codes")
    .select("code, user_id, expires_at")
    .eq("code", code)
    .maybeSingle();

  if (error || !linkRow) {
    await sendTelegramMessage(
      chatId,
      "Invalid or unknown link code. Please generate a fresh link from the website."
    );
    return;
  }

  if (new Date(linkRow.expires_at).getTime() < Date.now()) {
    await admin.from("telegram_link_codes").delete().eq("code", code);
    await sendTelegramMessage(
      chatId,
      "This link code has expired. Please generate a new one from the website."
    );
    return;
  }

  // Replace any previous link for either this user or this chat ID
  await admin.from("telegram_links").delete().eq("user_id", linkRow.user_id);
  await admin.from("telegram_links").delete().eq("telegram_chat_id", chatId);

  let { error: insertError } = await admin.from("telegram_links").insert({
    telegram_chat_id: chatId,
    user_id: linkRow.user_id,
    telegram_username: username || null,
  });

  if (insertError) {
    throw new Error(`Failed to save Telegram link: ${insertError.message}`);
  }

  await admin.from("telegram_link_codes").delete().eq("code", code);

  await sendTelegramMessage(
    chatId,
    [
      "Account linked!",
      "Send any expense like: cab 250, coffee 120",
      "Or paste a bank SMS alert directly.",
      "Commands: /summary, /insights, /help",
    ].join("\n")
  );
}

async function sendMonthlySummary(
  admin: SupabaseClient,
  chatId: number,
  userId: string
): Promise<void> {
  let current = getYearMonth(0);
  let previous = getYearMonth(-1);

  let currentExpenses = await getExpenses(admin, userId, current.monthKey);
  let previousExpenses = await getExpenses(admin, userId, previous.monthKey);

  if (currentExpenses.length === 0) {
    await sendTelegramMessage(
      chatId,
      `No expenses logged for ${current.monthKey} yet.\nSend something like: cab 250, lunch 180`
    );
    return;
  }

  let comparison = compareMonthlySpend(currentExpenses, previousExpenses);
  let breakdown = getAllCategoryTotals(currentExpenses);
  let forecast = forecastMonthEnd(
    currentExpenses,
    current.year,
    current.monthNumber
  );

  let lines: string[] = [
    `Spending Summary (${current.monthKey})`,
    `Total spent: ${comparison.currentTotal} (${currentExpenses.length} items)`,
  ];

  if (comparison.percentChange !== null) {
    let sign = comparison.percentChange >= 0 ? "+" : "";
    lines.push(
      `Vs ${previous.monthKey}: ${sign}${comparison.percentChange}% (${sign}${comparison.difference})`
    );
  }

  lines.push(
    `Daily avg: ${forecast.dailyAverage} | Projected month-end: ${forecast.projectedTotal}`,
    "",
    "By category:"
  );

  breakdown.forEach((row) => {
    if (row.total > 0) {
      lines.push(`- ${row.category}: ${row.total} (${row.percent}%)`);
    }
  });

  await sendTelegramMessage(chatId, lines.join("\n"));
}

function buildCategoryButtons(
  expense: ExpenseRecord
): Array<Array<{ text: string; callback_data: string }>> {
  let rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < VALID_CATEGORIES.length; i += 3) {
    let slice = VALID_CATEGORIES.slice(i, i + 3);
    rows.push(
      slice.map((cat) => ({
        text: cat,
        callback_data: `fix:${expense.id}:${cat}`,
      }))
    );
  }
  return rows;
}

async function handleCallbackQuery(
  admin: SupabaseClient,
  query: TelegramCallbackQuery
): Promise<void> {
  let data = query.data || "";
  let chatId = query.message?.chat.id;

  if (!data.startsWith("fix:") || !chatId) {
    await answerCallbackQuery(query.id);
    return;
  }

  let parts = data.split(":");
  let expenseId = parts[1];
  let newCategory = parts[2];

  if (!expenseId || !isValidCategory(newCategory)) {
    await answerCallbackQuery(query.id, "Invalid category.");
    return;
  }

  let userId = await getLinkedUserId(admin, chatId);
  if (!userId) {
    await answerCallbackQuery(query.id, "Account not linked.");
    return;
  }

  let updated = await updateExpenseCategory(
    admin,
    userId,
    expenseId,
    newCategory
  );
  if (!updated) {
    await answerCallbackQuery(query.id, "Expense not found.");
    return;
  }

  await saveMerchantRule(admin, userId, updated.item, newCategory);
  await answerCallbackQuery(query.id, `Updated to ${newCategory}`);
  await sendTelegramMessage(
    chatId,
    `Updated "${updated.item}" -> ${newCategory} (remembered for future expenses).`
  );
}

async function handleIncomingMessage(
  admin: SupabaseClient,
  message: TelegramMessage
): Promise<void> {
  let chatId = message.chat.id;
  let text = (message.text || "").trim();
  if (!text) {
    return;
  }

  // Handle /start <code>
  if (text.startsWith("/start")) {
    let parts = text.split(/\s+/);
    let code = parts[1]?.trim();
    if (code) {
      await handleLinkCodeCommand(admin, chatId, message.from?.username, code);
      return;
    }

    let existingUserId = await getLinkedUserId(admin, chatId);
    if (existingUserId) {
      await sendTelegramMessage(
        chatId,
        "Your Telegram is already connected! Send any expense or type /summary."
      );
    } else {
      await sendTelegramMessage(
        chatId,
        "To connect your account, sign in on the Expense Tracking Agent website and click 'Connect Telegram'."
      );
    }
    return;
  }

  if (text === "/help") {
    await sendTelegramMessage(
      chatId,
      [
        "How to use:",
        "- Send an expense: cab 250, coffee 120",
        "- Or paste a bank/UPI SMS alert",
        "- /summary or /insights — view this month's spending",
      ].join("\n")
    );
    return;
  }

  let userId = await getLinkedUserId(admin, chatId);
  if (!userId) {
    await sendTelegramMessage(
      chatId,
      "Your Telegram is not linked yet. Open the website, sign in, and click 'Connect Telegram'."
    );
    return;
  }

  if (text === "/summary" || text === "/insights") {
    await sendMonthlySummary(admin, chatId, userId);
    return;
  }

  // Normal text or pasted bank SMS -> run the shared ingestion agent
  try {
    let result = await ingestExpenses({
      client: admin,
      userId,
      text,
      source: "telegram",
    });

    if (result.inserted.length === 0 && result.skippedDuplicates > 0) {
      await sendTelegramMessage(
        chatId,
        "Already logged — skipped duplicate expense."
      );
      return;
    }

    if (result.inserted.length === 0) {
      await sendTelegramMessage(
        chatId,
        "I couldn't find an expense in that message. Try: cab 250, lunch 180"
      );
      return;
    }

    let current = getYearMonth(0);
    let monthExpenses = await getExpenses(admin, userId, current.monthKey);
    let monthTotal = totalExpense(monthExpenses);

    let lines = ["Logged:"];
    result.inserted.forEach((item) => {
      lines.push(`- ${item.item}: ${item.price} [${item.category}]`);
    });
    if (result.skippedDuplicates > 0) {
      lines.push(`(Skipped ${result.skippedDuplicates} duplicate)`);
    }
    lines.push(`This month's total: ${monthTotal}`);

    await sendTelegramMessage(chatId, lines.join("\n"));

    // Ask 1-tap confirmation if an item had low confidence
    if (result.needsReview.length > 0) {
      let uncertain = result.needsReview[0];
      await sendTelegramMessage(
        chatId,
        `Not 100% sure about "${uncertain.item}" (${uncertain.price}). Tap to change category if needed:`,
        buildCategoryButtons(uncertain)
      );
    }
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      await sendTelegramMessage(chatId, err.message);
      return;
    }
    console.error("Telegram ingestion error:", err);
    await sendTelegramMessage(
      chatId,
      "Sorry, something went wrong while logging that expense."
    );
  }
}

// ---------------- Express Routes ----------------

export const telegramRouter: Router = Router();

// Website checks whether this user has linked Telegram
telegramRouter.get(
  "/api/telegram/status",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let client = createUserSupabase(req.accessToken!);
      let { data, error } = await client
        .from("telegram_links")
        .select("telegram_username, linked_at")
        .eq("user_id", req.userId!)
        .maybeSingle();

      if (error) {
        throw new Error(error.message);
      }

      return res.status(200).json({
        linked: Boolean(data),
        telegramUsername: data?.telegram_username ?? null,
        linkedAt: data?.linked_at ?? null,
        botUsername: TELEGRAM_BOT_USERNAME || null,
      });
    } catch (err) {
      console.error("GET /api/telegram/status error:", err);
      return res.status(500).json({ error: "Failed to check Telegram status." });
    }
  }
);

// Website generates a 10-minute one-time code to link Telegram
telegramRouter.post(
  "/api/telegram/link-code",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let client = createUserSupabase(req.accessToken!);
      let userId = req.userId!;
      let code = crypto.randomBytes(6).toString("hex");
      let expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      await client.from("telegram_link_codes").delete().eq("user_id", userId);

      let { error } = await client.from("telegram_link_codes").insert({
        code,
        user_id: userId,
        expires_at: expiresAt,
      });

      if (error) {
        throw new Error(error.message);
      }

      let deepLink = TELEGRAM_BOT_USERNAME
        ? `https://t.me/${TELEGRAM_BOT_USERNAME}?start=${code}`
        : null;

      return res.status(201).json({
        code,
        expiresAt,
        botUsername: TELEGRAM_BOT_USERNAME || null,
        deepLink,
      });
    } catch (err) {
      console.error("POST /api/telegram/link-code error:", err);
      return res
        .status(500)
        .json({ error: "Failed to create Telegram link code." });
    }
  }
);

// Website unlinks Telegram
telegramRouter.delete(
  "/api/telegram/link",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      let client = createUserSupabase(req.accessToken!);
      let { error } = await client
        .from("telegram_links")
        .delete()
        .eq("user_id", req.userId!);

      if (error) {
        throw new Error(error.message);
      }

      return res.status(200).json({ unlinked: true });
    } catch (err) {
      console.error("DELETE /api/telegram/link error:", err);
      return res.status(500).json({ error: "Failed to unlink Telegram." });
    }
  }
);

// Telegram sends incoming updates here
telegramRouter.post(
  "/api/telegram/webhook",
  async (req: Request, res: Response) => {
    if (TELEGRAM_WEBHOOK_SECRET) {
      let headerSecret = req.headers["x-telegram-bot-api-secret-token"];
      if (headerSecret !== TELEGRAM_WEBHOOK_SECRET) {
        return res.status(401).json({ error: "Invalid Telegram webhook secret." });
      }
    }

    let admin = createAdminSupabase();
    if (!admin) {
      console.error(
        "SUPABASE_SERVICE_ROLE_KEY is missing; cannot process Telegram webhook."
      );
      return res.status(200).json({ ok: false });
    }

    let update = req.body as TelegramUpdate;
    try {
      if (update.callback_query) {
        await handleCallbackQuery(admin, update.callback_query);
      } else if (update.message) {
        await handleIncomingMessage(admin, update.message);
      }
    } catch (err) {
      console.error("Telegram webhook error:", err);
    }

    return res.status(200).json({ ok: true });
  }
);
