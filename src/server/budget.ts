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

type Ledger = { month: string; spent: number; day: string; today: number; questions: number; documents: number };

function current(ledger: Ledger | null, now: Date): Ledger {
  const day = now.toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const kept = ledger?.month === month ? ledger : null;
  if (kept?.day === day) return { ...kept };
  return { month, spent: kept?.spent ?? 0, day, today: 0, questions: 0, documents: 0 };
}

export type Reservation = { usd: number; month: string; day: string };
export type LedgerLimits = { monthlyUsd: number; dailyUsd: number; questionsPerDay: number; documentsPerDay: number };

const KEY = 'ledger';

/**
 * Set aside the most a request can cost, before sending it. Requests running
 * at the same time each hold their own share, so together they cannot pass
 * the budget. Returns null when it does not fit.
 */
export function reserve(store: ManoStore, limits: LedgerLimits, usd: number, isDocument: boolean, now = new Date()): Promise<Reservation | null> {
  return change<Ledger, Reservation | null>(store, KEY, (stored) => {
    const ledger = current(stored, now);
    if (
      ledger.spent + usd > limits.monthlyUsd ||
      ledger.today + usd > limits.dailyUsd ||
      ledger.questions >= limits.questionsPerDay ||
      (isDocument && ledger.documents >= limits.documentsPerDay)
    ) {
      return { result: null };
    }
    ledger.spent += usd;
    ledger.today += usd;
    ledger.questions += 1;
    if (isDocument) ledger.documents += 1;
    return { value: ledger, result: { usd, month: ledger.month, day: ledger.day } };
  });
}

/** Replace what was set aside with the real cost. Returns the month's total. */
export function settle(store: ManoStore, held: Reservation, usd: number, now = new Date()): Promise<number> {
  return change<Ledger, number>(store, KEY, (stored) => {
    const ledger = current(stored, now);
    if (ledger.month === held.month) ledger.spent = Math.max(0, ledger.spent + usd - held.usd);
    if (ledger.day === held.day) ledger.today = Math.max(0, ledger.today + usd - held.usd);
    return { value: ledger, result: ledger.spent };
  });
}
