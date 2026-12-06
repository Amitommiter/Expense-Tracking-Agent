type categoryType =
  | "Housing"
  | "Groceries"
  | "Transport"
  | "Health"
  | "Loans"
  | "others";

interface ExpenseType {
  id: number;
  item: string;
  category: categoryType;
  date: Date;
  notes?: string;
  price: number;
}
let categoryTotal = new Map<string, number>();
let result: ExpenseType[] = [
  { id: 1, item: "Rent", category: "Housing", date: new Date(), price: 10000 },
  { id: 2, item: "Cab", category: "Transport", date: new Date(), price: 50 },
  { id: 3, item: "Rent", category: "Housing", date: new Date(), price: 10000 },
  { id: 4, item: "Cab", category: "Transport", date: new Date(), price: 50 },
];
function totalExpense(result: ExpenseType[]): number {
  let ans: number = 0;
  result.forEach((item) => {
    ans += item.price;
  });
  return ans;
}

function categoryByTotal(mp: Map<string, number>,item: ExpenseType[],search: categoryType): number {
  item.forEach((i) => {
    const total = mp.get(i.category) ?? 0;
    mp.set(i.category, total + i.price);
  });
  return mp.get(search) ?? 0;
}

console.log(categoryByTotal(categoryTotal,result,"Transport"));
