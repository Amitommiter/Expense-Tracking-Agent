import assert from "node:assert/strict";
import "dotenv/config";
import {
  buildSpendingInsights,
  extractExpensesWithGemini,
  guessCategoryFromRules,
  parseExpensesFromCsv,
} from "./agent";
import {
  categoryByTotal,
  compareMonthlySpend,
  ExpenseRecord,
  forecastMonthEnd,
  makeDedupeHash,
  MerchantRule,
  totalExpense,
} from "./expenses";

let passed = 0;
let failed = 0;

async function runCase(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}:`, err);
  }
}

async function main() {
  const sampleCurrent: ExpenseRecord[] = [
    {
      id: "1",
      user_id: "u1",
      item: "Rent",
      price: 10000,
      category: "Housing",
      expense_date: "2026-12-01",
      source: "web",
      confidence: 1,
      created_at: "2026-12-01",
    },
    {
      id: "2",
      user_id: "u1",
      item: "Uber Ride",
      price: 250,
      category: "Transport",
      expense_date: "2026-12-02",
      source: "telegram",
      confidence: 0.95,
      created_at: "2026-12-02",
    },
    {
      id: "3",
      user_id: "u1",
      item: "Swiggy",
      price: 450,
      category: "Groceries",
      expense_date: "2026-12-05",
      source: "csv",
      confidence: 1,
      created_at: "2026-12-05",
    },
  ];

  const samplePrevious: ExpenseRecord[] = [
    {
      id: "4",
      user_id: "u1",
      item: "Rent",
      price: 10000,
      category: "Housing",
      expense_date: "2026-11-01",
      source: "web",
      confidence: 1,
      created_at: "2026-11-01",
    },
  ];

  const rules: MerchantRule[] = [
    {
      id: "r1",
      user_id: "u1",
      keyword: "blue tokai",
      category: "Groceries",
      created_at: "2026-12-01",
    },
  ];

  await runCase("Deterministic totalExpense & categoryByTotal", () => {
    assert.equal(totalExpense(sampleCurrent), 10700);
    assert.equal(categoryByTotal(sampleCurrent, "Housing"), 10000);
    assert.equal(categoryByTotal(sampleCurrent, "Transport"), 250);
    assert.equal(categoryByTotal(sampleCurrent, "Health"), 0);
  });

  await runCase("Period comparison & month-end forecast", () => {
    let cmp = compareMonthlySpend(sampleCurrent, samplePrevious);
    assert.equal(cmp.difference, 700);
    assert.equal(cmp.percentChange, 7);

    let forecast = forecastMonthEnd(sampleCurrent, 2026, 11);
    assert.equal(forecast.spentSoFar, 10700);
    assert.ok(forecast.projectedTotal >= 10700);
  });

  await runCase("Idempotency hash ignores case and extra spaces", () => {
    let h1 = makeDedupeHash("u1", " Uber Ride ", 250, "2026-12-02");
    let h2 = makeDedupeHash("u1", "uber ride", 250.0, "2026-12-02");
    assert.equal(h1, h2);
  });

  await runCase("Hybrid rules override & 0-token CSV parsing", async () => {
    assert.equal(guessCategoryFromRules("Blue Tokai Coffee", rules), "Groceries");
    assert.equal(guessCategoryFromRules("Apollo Pharmacy", rules), "Health");

    let csv = [
      "Date,Narration,Debit,Credit",
      "14-12-2026,Uber Auto,180,",
      "14-12-2026,Salary,,60000",
      "14-12-2026,Blue Tokai,320,",
    ].join("\n");

    let parsed = await parseExpensesFromCsv(csv, rules, "u1");
    assert.equal(parsed.usedLlm, false);
    assert.equal(parsed.drafts.length, 2);
    assert.equal(parsed.drafts[0].category, "Transport");
    assert.equal(parsed.drafts[1].category, "Groceries");
  });

  await runCase("Insights engine detects recurring charges and top category", () => {
    let summary = buildSpendingInsights({
      monthKey: "2026-12",
      previousMonthKey: "2026-11",
      year: 2026,
      monthNumber: 12,
      currentExpenses: sampleCurrent,
      previousExpenses: samplePrevious,
    });
    assert.equal(summary.total, 10700);
    assert.ok(summary.insights.some((line) => line.includes("Housing is your #1 category")));
    assert.ok(summary.insights.some((line) => line.includes("Recurring charges spotted: Rent (2x)")));
  });

  if (process.argv.includes("--live")) {
    await runCase("Live Gemini structured extraction from messy SMS", async () => {
      let sms =
        "INR 420.00 debited via UPI for ZOMATO on 14-12-2026. Paid Rs 180 auto.";
      let items = await extractExpensesWithGemini(sms, rules);
      assert.ok(items.length >= 2);
      assert.ok(items.some((i) => i.price === 420 && i.category === "Groceries"));
    });
  }

  console.log(`\nEval summary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

main();
