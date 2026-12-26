import type Anthropic from '@anthropic-ai/sdk';
import { change, type ManoStore } from './store';

/** US dollars per million tokens. */
export type Price = { input: number; output: number };

export type BudgetOptions = {
  /** The most to spend in a calendar month (UTC), in US dollars. */
  monthlyUsd: number;
  /** The most to spend in one day, so one bad day cannot use up the month. Default: a tenth of the month. */
  dailyUsd?: number;
  /** Needed for a model the library has no price for. */
  price?: Price;
};

/** Anthropic's list prices, December 2026. Prompts over 100K tokens on Haiku 5.5 cost more. */
const PRICES: [prefix: string, price: Price, long?: Price][] = [
  ['claude-haiku-5-5', { input: 0.1, output: 0.5 }, { input: 0.5, output: 2.5 }],
  ['claude-haiku-4-5', { input: 1, output: 5 }],
  ['claude-sonnet-5-6', { input: 2, output: 10 }],
  ['claude-sonnet-5-5', { input: 2, output: 10 }],
  ['claude-opus-5-6', { input: 4, output: 20 }],
  ['claude-opus-5-5', { input: 4, output: 20 }],
];
const LONG_PROMPT = 100_000;

export function priceFor(model: string, own?: Price): ((inputTokens: number) => Price) | null {
  if (own) return () => own;
  const found = PRICES.find(([prefix]) => model === prefix || model.startsWith(`${prefix}-`));
  if (!found) return null;
  return (inputTokens) => (inputTokens > LONG_PROMPT && found[2]) || found[1];
}

/** What a request could cost at most, before it is sent. Assumes a token per character and a full-length answer. */
export function mostItCanCost(price: (n: number) => Price, chars: number, documentTokens: number, maxOutput: number): number {
  const input = chars + documentTokens;
  const p = price(input);
  // Writing to the prompt cache costs a quarter more than plain input.
  return (input * 1.25 * p.input + maxOutput * p.output) / 1e6;
}

/** What a request did cost. */
export function costOf(price: (n: number) => Price, usage: Anthropic.Usage): number {
  const written = usage.cache_creation_input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const p = price(usage.input_tokens + written + read);
  return ((usage.input_tokens + written * 1.25 + read * 0.1) * p.input + usage.output_tokens * p.output) / 1e6;
}

export type Ledger = {
  month: string;
  spent: number;
  /** Questions this month. */
  asked?: number;
  day: string;
  today: number;
  questions: number;
  documents: number;
};

function current(ledger: Ledger | null, now: Date): Ledger {
  const day = now.toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const kept = ledger?.month === month ? ledger : null;
  if (kept?.day === day) return { ...kept };
  return { month, spent: kept?.spent ?? 0, asked: kept?.asked ?? 0, day, today: 0, questions: 0, documents: 0 };
}

export type LedgerLimits = {
  monthlyUsd: number;
  dailyUsd: number;
  questionsPerMonth: number;
  questionsPerDay: number;
  documentsPerDay: number;
};

/** A running total and what it may reach. */
export type Allowance = { store: ManoStore; key: (now: Date) => string; limits: LedgerLimits };

type Hold = { allowance: Allowance; key: string; month: string; day: string };
export type Reservation = { usd: number; isDocument: boolean; holds: Hold[] };

/**
 * Set aside the most a request can cost, before sending it. Requests running
 * at the same time each hold their own share, so together they cannot pass
 * the budget. Returns null when it does not fit in every allowance.
 */
export async function reserve(allowances: Allowance[], usd: number, isDocument: boolean, now = new Date()): Promise<Reservation | null> {
  const held: Reservation = { usd, isDocument, holds: [] };
  for (const allowance of allowances) {
    const { store, limits } = allowance;
    const key = allowance.key(now);
    const hold = await change<Ledger, Hold | null>(store, key, (stored) => {
      const ledger = current(stored, now);
      const asked = ledger.asked ?? 0;
      if (
        ledger.spent + usd > limits.monthlyUsd ||
        ledger.today + usd > limits.dailyUsd ||
        asked >= limits.questionsPerMonth ||
        ledger.questions >= limits.questionsPerDay ||
        (isDocument && ledger.documents >= limits.documentsPerDay)
      ) {
        return { result: null };
      }
      ledger.spent += usd;
      ledger.today += usd;
      ledger.asked = asked + 1;
      ledger.questions += 1;
      if (isDocument) ledger.documents += 1;
      return { value: ledger, result: { allowance, key, month: ledger.month, day: ledger.day } };
    });
    if (!hold) {
      await settle(held, null);
      return null;
    }
    held.holds.push(hold);
  }
  return held;
}

/**
 * Replace what was set aside with the real cost, or with null when nothing
 * was used, which also gives the question back. Returns each month's total.
 */
export function settle(held: Reservation, usd: number | null): Promise<number[]> {
  const back = usd === null ? 1 : 0;
  const difference = (usd ?? 0) - held.usd;
  return Promise.all(
    held.holds.map(({ allowance, key, month, day }) =>
      change<Ledger, number>(allowance.store, key, (stored) => {
        if (stored?.month !== month) return { result: stored?.spent ?? 0 };
        const ledger = { ...stored };
        ledger.spent = Math.max(0, ledger.spent + difference);
        ledger.asked = Math.max(0, (ledger.asked ?? 0) - back);
        if (ledger.day === day) {
          ledger.today = Math.max(0, ledger.today + difference);
          ledger.questions = Math.max(0, ledger.questions - back);
          if (held.isDocument) ledger.documents = Math.max(0, ledger.documents - back);
        }
        return { value: ledger, result: ledger.spent };
      }),
    ),
  );
}
