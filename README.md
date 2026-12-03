# Expense Tracking Agent

A TypeScript prototype for tracking expenses and experimenting with a Gemini-powered terminal chat. The expense calculations and chat are currently separate.

## What’s in the repo

- [`index.ts`](./index.ts) defines the expense record and calculates overall and per-category totals from sample data.
- [`Chat.ts`](./Chat.ts) runs an interactive Gemini chat that keeps model replies in memory for the current session. Enter `Stop` to exit.
- [`expense.json`](./expense.json) is a local expense data file. The current chat does not load it.

## Project status

This is an early prototype: the chat does not yet add expenses or answer questions from the expense data. To experiment with the chat locally, configure `GEMINI_API_KEY` in your environment. Keep API keys and personal expense records out of commits.
