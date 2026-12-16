/**
 * What a call would have cost at Anthropic's API list prices, in US dollars.
 *
 * Source: https://platform.claude.com/docs/en/about-claude/pricing ("Model
 * pricing"), checked 2026-12-16. Prices are per million tokens: base input,
 * cache writes at the 5-minute and at the 1-hour rate, cache reads (hits and
 * refreshes) and output.
 *
 * Haiku 5.5 has a long-context tier: a call whose prompt (input + cache
 * writes + cache reads) is over 100,000 tokens pays the higher rates for all
 * of it, output included. The tier is each call's own, so only a single
 * call's counts may be priced, never a sum of several. The other models here
 * have one rate whatever the prompt's length.
 *
 * Not modelled, because none of it is in the transcripts read so far: fast
 * mode (every call recorded `speed: "standard"`), US-only inference
 * (`inference_geo` is "not_available") and the batch discount (Claude Code
 * does not batch).
 *
 * A model missing from the table is unpriced: its calls are counted apart and
 * named, never costed at $0.
 */

import type { Usage } from "./parse";

export type Rates = {
  input: number;
  write5m: number;
  write1h: number;
  read: number;
  output: number;
};

/** A model's rates, and those of a call whose prompt is over `long.over` tokens. */
export type Price = Rates & { long?: { over: number; rates: Rates } };

const p = (input: number, write5m: number, write1h: number, read: number, output: number) => ({
  input,
  write5m,
  write1h,
  read,
  output,
});

/** By model family: the id without a date or a `[1m]` suffix. */
const PRICES: Record<string, Price> = {
  "claude-fable-5-2": p(8, 10, 16, 0.2, 40),
  "claude-mythos-5-2": p(8, 10, 16, 0.2, 40),
  "claude-fable-5-1": p(10, 12.5, 20, 0.25, 50),
  "claude-mythos-5-1": p(10, 12.5, 20, 0.25, 50),
  "claude-fable-5": p(10, 12.5, 20, 1, 50),
  "claude-mythos-5": p(10, 12.5, 20, 1, 50),
  "claude-opus-5-5": p(4, 5, 8, 0.2, 20),
  "claude-opus-5": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-8": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-7": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-6": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-5": p(5, 6.25, 10, 0.5, 25),
  "claude-opus-4-1": p(15, 18.75, 30, 1.5, 75),
  "claude-opus-4": p(15, 18.75, 30, 1.5, 75),
  "claude-sonnet-5-5": p(2, 2.5, 4, 0.1, 10),
  "claude-sonnet-5": p(2, 2.5, 4, 0.2, 10),
  "claude-sonnet-4-6": p(3, 3.75, 6, 0.3, 15),
  "claude-sonnet-4-5": p(3, 3.75, 6, 0.3, 15),
  "claude-sonnet-4": p(3, 3.75, 6, 0.3, 15),
  "claude-haiku-5-5": {
    ...p(0.1, 0.125, 0.2, 0.01, 0.5),
    long: { over: 100_000, rates: p(0.5, 0.625, 1, 0.05, 2.5) },
  },
  "claude-haiku-4-5": p(1, 1.25, 2, 0.1, 5),
  "claude-3-5-haiku": p(0.8, 1, 1.6, 0.08, 4),
};

/**
 * The family a model id belongs to: `claude-haiku-4-5-20251001` is
 * `claude-haiku-4-5`, `claude-opus-5[1m]` is `claude-opus-5`, and a cloud
 * platform's `us.anthropic.claude-…-v1:0` is its `claude-…`.
 */
export function familyOf(model: string): string {
  const start = model.indexOf("claude-");
  return model
    .slice(Math.max(0, start))
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-v\d+(:\d+)?$/, "")
    .replace(/[-@]\d{8}$/, "");
}

export function priceOf(model: string): Price | null {
  return PRICES[familyOf(model)] ?? null;
}

type Counts = Pick<Usage, "input" | "cacheWrite" | "cacheWrite1h" | "cacheRead" | "output">;

/**
 * A call's prompt length: everything it sent. A whole number of tokens, so
 * rounded: a split call's counts, put back together from its parts, can be
 * off by a float's last digit, enough to put 100,000 over the limit.
 */
export function promptLength(u: Counts): number {
  return Math.round(u.input + u.cacheWrite + u.cacheRead);
}

/**
 * One call's cost in dollars, at the rates its own prompt length puts it in:
 * `u` is one call's counts, never a sum. Calls read before the
 * 5-minute/1-hour split was kept (archived transcripts, cached cloud
 * sessions) have no `cacheWrite1h`: all their cache writes are priced at the
 * 5-minute rate, the lower bound.
 */
export function costOf(price: Price, u: Counts): number {
  const rates = price.long && promptLength(u) > price.long.over ? price.long.rates : price;
  const hour = Math.min(u.cacheWrite1h ?? 0, u.cacheWrite);
  return (
    (u.input * rates.input +
      (u.cacheWrite - hour) * rates.write5m +
      hour * rates.write1h +
      u.cacheRead * rates.read +
      u.output * rates.output) /
    1e6
  );
}
