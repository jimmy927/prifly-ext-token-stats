import { expect, test } from "bun:test";
import { Answerer, readParams } from "../answer";
import { decodeArchive, encodeArchive } from "../archive";
import { freshState, readText, type Usage } from "../parse";
import { costOf, familyOf, priceOf } from "../prices";
import { buildColumns } from "../store";

const AT = "2026-09-20T10:00:00Z";

/** An assistant line as Claude Code writes it, with the cache writes split by lifetime. */
const line = (id: string, model: string, usage: Record<string, unknown>) =>
  JSON.stringify({
    type: "assistant",
    timestamp: AT,
    requestId: `r${id}`,
    cwd: "/tmp/x",
    message: { id, model, usage },
  });

const opus = line("1", "claude-opus-5-5", {
  input_tokens: 1000,
  cache_creation_input_tokens: 3000,
  cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 },
  cache_read_input_tokens: 100_000,
  output_tokens: 500,
});
const haiku = line("2", "claude-haiku-4-5-20251001", {
  input_tokens: 2000,
  cache_creation_input_tokens: 1000,
  cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 },
  cache_read_input_tokens: 50_000,
  output_tokens: 1000,
});
const fable = line("3", "claude-fable-5-1[1m]", {
  input_tokens: 10,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 200_000,
  output_tokens: 4000,
});
const mystery = line("4", "claude-nonesuch-9", {
  input_tokens: 1_000_000,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 1_000_000,
});

const read = (...lines: string[]) => readText(freshState("a@x.com"), lines.join("\n"));

function answer(usages: Usage[], split: string) {
  const cols = buildColumns([{ sessionId: "s", title: "t", source: "local", repo: "r", usages }]);
  const params = readParams(
    { from: String(Date.parse(AT) - 3_600_000), to: String(Date.parse(AT) + 3_600_000), split },
    0,
  );
  return new Answerer(cols).answer(params);
}

test("a call costs its counts at its model's rates, 1-hour cache writes at the 1-hour rate", () => {
  const [o, h] = read(opus, haiku);
  expect(o?.cacheWrite1h).toBe(2000);
  // Opus 5.5: 1000×$4 + 1000×$5 (5m) + 2000×$8 (1h) + 100k×$0.20 + 500×$20, per million.
  expect(costOf(priceOf("claude-opus-5-5") ?? fail(), o ?? fail())).toBeCloseTo(0.055, 10);
  // Haiku 4.5, dated id: 2000×$1 + 1000×$1.25 + 50k×$0.10 + 1000×$5, per million.
  expect(familyOf("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  expect(costOf(priceOf("claude-haiku-4-5-20251001") ?? fail(), h ?? fail())).toBeCloseTo(
    0.01325,
    10,
  );
  const total = answer(
    [o, h].filter((u) => u !== undefined),
    "none",
  );
  expect(total.series[0]?.total).toBeCloseTo(0.06825, 10);
  expect(total.rows[0]?.cost).toBeCloseTo(0.06825, 10);
});

test("a call with no 1-hour split, as archived before it was kept, pays the 5-minute rate", () => {
  const price = priceOf("claude-opus-5") ?? fail();
  const old = { input: 0, cacheWrite: 1_000_000, cacheRead: 0, output: 0 };
  expect(costOf(price, old)).toBe(6.25);
  expect(costOf(price, { ...old, cacheWrite1h: 1_000_000 })).toBe(10);
  const [o] = read(opus);
  const files = [
    { path: "/p/a.jsonl", sessionId: "a", parentId: null, title: "", usages: [o ?? fail()] },
  ];
  expect(decodeArchive(JSON.parse(JSON.stringify(encodeArchive(files))))).toEqual(files);
});

test("an unpriced model is reported, not costed at $0", () => {
  const result = answer(read(opus, mystery), "model");
  expect(priceOf("claude-nonesuch-9")).toBeNull();
  expect(result.unpriced).toEqual({ calls: 1, models: ["claude-nonesuch-9"] });
  expect(result.series.map((s) => s.key)).toEqual(["claude-opus-5-5"]);
  expect(result.rows.find((r) => r.key === "claude-nonesuch-9")?.calls).toBe(1);
  expect(answer(read(opus), "model").unpriced).toEqual({ calls: 0, models: [] });
});

test("cost is the default measure and splits by model with the dearest on top", () => {
  const result = answer(read(haiku, opus, fable), "model");
  expect(result.series.map((s) => s.key)).toEqual([
    "claude-fable-5-1[1m]",
    "claude-opus-5-5",
    "claude-haiku-4-5-20251001",
  ]);
  // Fable 5.1: 10×$10 + 200k×$0.25 + 4000×$50, per million.
  expect(result.series[0]?.total).toBeCloseTo(0.2501, 10);
  expect(result.rows.map((r) => r.key)).toEqual(result.series.map((s) => s.key));
});

const MILLION = 1_000_000;

test.each([
  ["claude-sonnet-5-5", 2, 2.5, 4, 0.1, 10],
  ["claude-fable-5-2", 8, 10, 16, 0.2, 40],
  ["claude-mythos-5-2", 8, 10, 16, 0.2, 40],
])("%s costs its list prices, however long the prompt", (model, ...rates) => {
  const [input, write5m, write1h, read, output] = rates;
  expect(priceOf(model)).toEqual({ input, write5m, write1h, read, output } as never);
});

/** Haiku 5.5's two tiers: input, 5-minute write, 1-hour write, read and output. */
const HAIKU_SHORT = { input: 0.1, write5m: 0.125, write1h: 0.2, read: 0.01, output: 0.5 };
const HAIKU_LONG = { input: 0.5, write5m: 0.625, write1h: 1, read: 0.05, output: 2.5 };

const haiku55 = () => priceOf("claude-haiku-5-5") ?? fail();

/** What a call of `input`, 5-minute, 1-hour, `read` and `output` tokens costs at `rates`. */
const at = (rates: typeof HAIKU_SHORT, tokens: number[]) => {
  const [input = 0, write5m = 0, write1h = 0, read = 0, output = 0] = tokens;
  return (
    (input * rates.input +
      write5m * rates.write5m +
      write1h * rates.write1h +
      read * rates.read +
      output * rates.output) /
    MILLION
  );
};

test("Haiku 5.5 is in the lower tier at a prompt of 100,000 tokens, the higher at 100,001", () => {
  const counts = {
    input: 1000,
    cacheWrite: 5000,
    cacheWrite1h: 2000,
    cacheRead: 94_000,
    output: 800,
  };
  expect(costOf(haiku55(), counts)).toBeCloseTo(
    at(HAIKU_SHORT, [1000, 3000, 2000, 94_000, 800]),
    12,
  );
  expect(costOf(haiku55(), { ...counts, input: 1001 })).toBeCloseTo(
    at(HAIKU_LONG, [1001, 3000, 2000, 94_000, 800]),
    12,
  );
  // Output is no part of the prompt.
  expect(costOf(haiku55(), { ...counts, output: 50_000 })).toBeCloseTo(
    at(HAIKU_SHORT, [1000, 3000, 2000, 94_000, 50_000]),
    12,
  );
});

test("a Haiku 5.5 prompt over the limit only by its cache reads pays the higher tier", () => {
  const counts = { input: 10, cacheWrite: 0, cacheRead: 150_000, output: 100 };
  expect(costOf(haiku55(), counts)).toBeCloseTo(at(HAIKU_LONG, [10, 0, 0, 150_000, 100]), 12);
});

/** A Haiku 5.5 call reading `cacheRead` tokens, as a transcript records it. */
const shortHaiku = (id: string, cacheRead: number, model = "claude-haiku-5-5") =>
  line(id, model, {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cacheRead,
    output_tokens: 1000,
  });

test("short Haiku 5.5 calls that add up to over 100,000 tokens each pay the lower tier", () => {
  const usages = read(...["a", "b", "c", "d"].map((id) => shortHaiku(id, 60_000)));
  const each = at(HAIKU_SHORT, [0, 0, 0, 60_000, 1000]);
  const result = answer(usages, "model");
  expect(result.rows[0]?.calls).toBe(4);
  expect(result.rows[0]?.cost).toBeCloseTo(4 * each, 12);
  expect(result.series[0]?.total).toBeCloseTo(4 * each, 12);
  expect(result.simulation.stretch.actual).toBeCloseTo(4 * each, 12);
});

/** The one call `u`, split 1:4 between two repositories. */
function split(u: Usage) {
  const cols = buildColumns([
    {
      sessionId: "s",
      title: "t",
      source: "local",
      repo: "(no repository)",
      usages: [u],
      writes: { a: 1, b: 4 },
    },
  ]);
  const params = readParams(
    { from: String(Date.parse(AT) - 3_600_000), to: String(Date.parse(AT) + 3_600_000) },
    0,
  );
  return new Answerer(cols).answer({ ...params, split: "repo" });
}

test("a call split across repositories takes the tier of the whole call", () => {
  const [u] = read(shortHaiku("a", 150_000));
  const whole = at(HAIKU_LONG, [0, 0, 0, 150_000, 1000]);
  const result = split(u ?? fail());
  // The larger part alone is 120,000 tokens, the smaller 30,000: under the limit.
  expect(result.rows.map((r) => r.key)).toEqual(["b", "a"]);
  expect(result.rows[0]?.cost).toBeCloseTo(0.8 * whole, 12);
  expect(result.rows[1]?.cost).toBeCloseTo(0.2 * whole, 12);
  expect(result.simulation.stretch.actual).toBeCloseTo(whole, 12);
});

test("a split call of exactly 100,000 tokens stays in the lower tier in the simulator", () => {
  // Put back together from its 1:4 parts, this prompt comes to 100000.00000000001.
  const [u] = read(shortHaiku("a", 99_984));
  const call = { ...(u ?? fail()), input: 5, cacheWrite: 11 };
  const whole = costOf(haiku55(), call);
  expect(whole).toBeLessThan(at(HAIKU_LONG, [0, 0, 0, 99_984, 0]));
  const result = split(call);
  expect(result.simulation.stretch.actual).toBeCloseTo(whole, 12);
  expect(result.simulation.stretch.largest).toBe(100_000);
});

test("dated, [1m] and cloud ids of the new models resolve to their price", () => {
  for (const family of [
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-fable-5-2",
    "claude-mythos-5-2",
  ]) {
    const price = priceOf(family) ?? fail();
    for (const id of [
      `${family}-20261101`,
      `${family}[1m]`,
      `${family}-20261101[1m]`,
      `us.anthropic.${family}-20261101-v1:0`,
    ]) {
      expect(priceOf(id)).toBe(price);
    }
  }
});

test("calls on the new models are in the cost and are not named as unpriced", () => {
  const models = [
    "claude-sonnet-5-5",
    "claude-haiku-5-5-20261101",
    "claude-fable-5-2[1m]",
    "claude-mythos-5-2",
  ];
  const usages = read(...models.map((model, k) => shortHaiku(String(k), 10_000, model)));
  const result = answer([...usages, ...read(mystery)], "model");
  expect(result.unpriced).toEqual({ calls: 1, models: ["claude-nonesuch-9"] });
  for (const model of models) {
    expect(result.rows.find((r) => r.key === model)?.cost).toBeGreaterThan(0);
  }
  expect(result.simulation.stretch.calls).toBe(4);
  expect(result.simulation.stretch.unpriced).toBe(1);
});

function fail(): never {
  throw new Error("missing");
}
