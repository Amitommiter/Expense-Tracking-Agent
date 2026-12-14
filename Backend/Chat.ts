// import fs from "fs"
import { GoogleGenAI } from "@google/genai";
import "dotenv/config";
// import * as readline from "node:readline/promises";
// import { stdin as input, stdout as output } from "node:process";
import express from "express";
import { Request, Response } from "express";
import cors from "cors";
import { requireAuth, AuthenticatedRequest, authRouter } from "./Authentication";
import { expenseRouter } from "./expenses";
import { agentRouter } from "./agent";
import { telegramRouter } from "./telegram";

// // let item: string = "Bus Ticket";
// // let amount: number = 300;
// // console.log("I bought", item, "for", amount);
// interface Expense {
//   item: string;
//   amount: number;
//   category: string;
// }
// // let myexpense: Expense = {
// //   item: "bus Ticket",
// //   amount: 300,
// //   category: "Transport",
// // };
// // let coffeeExpense: Expense = {
// //   item: "Expresso",
// //   amount: 800,
// //   category: "Food",
// // };

// function readExpense():Expense[]{
//   if(fs.existsSync("expense.json")){
//     let textData = fs.readFileSync("expense.json","utf-8");
//     return JSON.parse(textData);
//   }else{
//     return []
//   }
// }
// let arrayExpense: Expense[] = readExpense();
// // arrayExpense.push(myexpense);
// // arrayExpense.push(coffeeExpense);

// // console.log(myexpense.category);

// function addExpense(item: string, amount: number, category: string) {
//   let myExpense: Expense = {
//     item: item,
//     amount: amount,
//     category: category,
//   };
//   arrayExpense.push(myExpense);
// }

// addExpense("Nike Bag", 7000, "Shopping");
// addExpense("Rent", 10000, "Others");
// addExpense("Gucci Bag", 8000, "Shopping");
// function totalExpense(targetCategory: String): number {
//   let total: number = 0;
//   for (let i of arrayExpense) {
//     if(i.category==targetCategory){
//         total+=i.amount;
//     }
//   }
//   return total;
// }

// let finalTotal : number = totalExpense("Shopping");

// function saveExpense(){
//   let textData = JSON.stringify(arrayExpense, null , 1);
//   fs.writeFileSync("expense.json", textData,"utf-8");
//   console.log("Exoense Saved!");
// }

// saveExpense();

// console.log(finalTotal);

let app = express();
app.set("trust proxy", 1);

app.use(cors({
  origin: true,
  allowedHeaders: ["Content-Type", "Authorization"],
})
);
app.use(express.static("docs"));
app.use(express.json());
app.use(authRouter);
app.use(expenseRouter);
app.use(agentRouter);
app.use(telegramRouter);
let ai = new GoogleGenAI({});
let port: number = Number(process.env.PORT) || 50001;

// interface context {
//   question : string,
//   history : Array<string>,
// }
// let History : context = {
//   question: "",
//   history:[],
// }

let lastInteraction_id: string | undefined = undefined;
async function callGemini(questions: string): Promise<string> {
  // History.question = questions
  let interaction = await ai.interactions.create({
    model: "gemini-3.1-flash-lite",
    input: questions,
    previous_interaction_id: lastInteraction_id,
  });
  // History.history.push(interaction.output_text ?? "");
  lastInteraction_id = interaction.id;
  let output: string = interaction.output_text ?? "";
  return output;
}

app.post(
  "/chat",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    let question = req.body.question ?? "";
    if (question.trim() === "") {
      res.status(400).json({ error: "Question cannot be empty." });
      return;
    }
    try {
      let reply = await callGemini(question);
      res.json({ reply });
    } catch (err) {
      console.error("Gemini error:", err);
      res.status(500).json({ error: "Failed to generate reply." });
    }
  }
);
app.listen(port, "0.0.0.0", () => {
  console.log(`Server running on port ${port}`);
});
// async function chatting() {
//   let rl = readline.createInterface({ input, output });
//   while (true) {
//     let questions = await rl.question("What do you want to ask  ");
//     if (questions == "Stop") {
//       break;
//     }
//     await callGemini(questions);
//   }
//   rl.close();
// }
//   chatting();

// type priority = "low " | "medium" | "high";
// interface task {
//   title: string;
//   priority: priority;
//   note?: String;
// }
// let result: task = {
//   title: "Running",
//   priority: "medium",
// };
