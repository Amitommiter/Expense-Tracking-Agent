// import fs from "fs"
import { GoogleGenAI } from "@google/genai";
import { OpenRouter } from "@openrouter/sdk";
import "dotenv/config";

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

const apiKey = process.env.GEMINI_API_KEY;
async function callGemini() {
  let ai = new GoogleGenAI({});
  let interaction = await ai.interactions.create({
    model: "gemini-3.5-flash",
    input: "my recent interview is taken by misha ",
    store : false,
  });
  console.log(interaction);
}
callGemini();
