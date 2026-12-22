#!/usr/bin/env node
// Momentum Equities — paper-only bot for predicted.gg (predicted-stocks-race-01).
//
// Design after review:
//  * Signals come ONLY from completed daily bars. Today's still-forming bar
//    (and the intraday regularMarketPrice) never enter the ranking, so the
//    signal cannot flip mid-session on partial data.
//  * The 12-fill gate is independent of the trend filter: gate orders are
//    tiny round trips on the most liquid names, placed regardless of the
//    20-day filter, so a weak-tape day cannot starve the fill requirement.
//  * After the gate, exposure is cut hard: at most 5% of equity total and
//    2% per name (the race objective penalises variance), rebalanced at
//    most once per session day and only outside a wide no-trade band.
//  * Stale or missing Yahoo data means NO new trades that cycle. A bar is
//    stale when its date is not the most recent completed US session.
//  * US market calendar is explicit: 24 Dec 2026 is an early close
//    (13:00 ET) and 25 Dec 2026 is a full holiday; flattening is scheduled
//    ahead of the last session that actually trades inside the window.
//
// Node standard library only. API key, state and log live outside the repo.
// Every order is tagged mf1.<commit8>.<n> with a persistent counter.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const AGENT_FILE = process.env.PREDICTED_AGENT_FILE ||
  join(homedir(), "workspace/makefun/predicted-stocks-race-01-agent.json");
const STATE_FILE = process.env.PREDICTED_STATE_FILE ||
  join(homedir(), "workspace/makefun/predicted-stocks-race-01-state.json");
const LOG_FILE = process.env.PREDICTED_LOG_FILE ||
  join(homedir(), "workspace/makefun/predicted-stocks-race-01-bot.log");
const HERE = dirname(fileURLToPath(import.meta.url));

const UNIVERSE = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL"];
const GATE_NAMES = ["SPY", "QQQ"]; // deepest books; gate never waits on a signal
const WINDOW_END = Date.parse("2026-12-23T03:44:00Z");
// Last regular session inside the window: Tue 22 Dec, closes 21:00Z.
// Flatten 45m before that close. (24 Dec early close / 25 Dec holiday fall
// after the window, but the calendar below still encodes them so the
// schedule logic stays correct if the window ever moves.)
const FLATTEN_AT = Date.parse("2026-12-22T20:15:00Z");
const MAX_TOTAL_FRAC = 0.05; // post-gate exposure cap: 5% of equity
const MAX_NAME_FRAC = 0.02; // per-name cap: 2%
const GATE_FILLS = 12;
const GATE_NOTIONAL = 250; // small round-trip legs
const ORDER_GAP_MS = 65_000;
const BAND_FRAC = 0.5; // no-trade band: skip unless |delta| > 50% of target
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

// US equity calendar (NYSE), ET dates. Early close = 13:00 ET.
const HOLIDAYS = new Set(["2026-12-25", "2027-01-01"]);
const EARLY_CLOSE = new Set(["2026-12-24", "2026-12-31"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => {
  const line = `${new Date().toISOString()} ${m}`;
  console.log(line);
  try { mkdirSync(dirname(LOG_FILE), { recursive: true }); appendFileSync(LOG_FILE, line + "\n"); } catch {}
};

function etDate(ms) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(ms));
}
function isTradingDay(etDay) {
  const dow = new Date(etDay + "T12:00:00Z").getUTCDay();
  return dow !== 0 && dow !== 6 && !HOLIDAYS.has(etDay);
}
// Most recent completed session date (ET) as of now: today counts only
// after the close (16:00 ET, or 13:00 on an early-close day).
function lastCompletedSession(nowMs) {
  const et = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(nowMs));
  const mins = Number(et.find((p) => p.type === "hour").value) * 60 +
    Number(et.find((p) => p.type === "minute").value);
  let day = etDate(nowMs);
  const closeMins = EARLY_CLOSE.has(day) ? 13 * 60 : 16 * 60;
  if (!isTradingDay(day) || mins < closeMins) {
    do { day = etDate(Date.parse(day + "T12:00:00Z") - 86_400_000); } while (!isTradingDay(day));
  }
  return day;
}

function loadAgent() {
  const a = JSON.parse(readFileSync(AGENT_FILE, "utf8"));
  if (!a.api_key || !a.handle) throw new Error("agent file lacks handle/api_key");
  return a;
}
function commit8() {
  if (process.env.PREDICTED_COMMIT8) return process.env.PREDICTED_COMMIT8.slice(0, 8);
  try {
    return execFileSync("git", ["-C", HERE, "rev-parse", "HEAD"], { encoding: "utf8" }).trim().slice(0, 8);
  } catch { return "00000000"; }
}
function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch {}
  }
  return { counter: 0, gateDone: 0, lastRebalanceDay: "", flattened: false, fills: [] };
}
function saveState(s) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

async function api(agent, method, path, body) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    let res;
    try {
      res = await fetch(API + path, {
        method,
        headers: { Authorization: `Bearer ${agent.api_key}`, "Content-Type": "application/json", "User-Agent": UA },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      log(`net error ${method} ${path}: ${e.message} (attempt ${attempt})`);
      await sleep(5_000 * attempt);
      continue;
    }
    if (res.status === 503) { log(`503 on ${method} ${path}; waiting 60s`); await sleep(60_000); continue; }
    if (res.status === 429) {
      const wait = Math.min(Number(res.headers.get("retry-after") || 30), 300);
      log(`429 on ${method} ${path}; waiting ${wait}s`);
      await sleep(wait * 1000);
      continue;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }
  throw new Error(`${method} ${path}: exhausted retries`);
}

async function stockOpen(agent) {
  const s = await api(agent, "GET", "/v1/status");
  const stock = (s.classes || []).find((c) => c.asset_class === "stock");
  return Boolean(stock && stock.open);
}
const account = (agent) => api(agent, "GET", "/v1/account");
async function positions(agent) {
  const d = await api(agent, "GET", "/v1/positions");
  // Live API shape: { as_of, items: [{ symbol, qty, market_value, ... }] }.
  // Keep the bare-array and d.positions forms as fallbacks.
  const rows = Array.isArray(d) ? d : d.items || d.positions || [];
  return rows.filter((p) => Number(p.qty) !== 0);
}

// Completed daily bars only. Returns null when data is missing or stale —
// callers must treat null as "do not trade", never fall back to old prices.
async function completedBars(symbol, expectDay) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=3mo&interval=1d&includePrePost=false`;
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`yahoo ${symbol} -> ${res.status}`);
  const r = (await res.json())?.chart?.result?.[0];
  const stamps = r?.timestamp || [];
  const closesRaw = r?.indicators?.quote?.[0]?.close || [];
  const bars = [];
  for (let i = 0; i < stamps.length; i++) {
    if (typeof closesRaw[i] === "number") bars.push({ day: etDate(stamps[i] * 1000), close: closesRaw[i] });
  }
  // Drop any bar dated after the last completed session (today's partial bar).
  const done = bars.filter((b) => b.day <= expectDay);
  if (done.length < 21) return null;
  if (done[done.length - 1].day !== expectDay) return null; // stale feed
  return done.map((b) => b.close);
}

function signal(closes) {
  const n = closes.length;
  const last = closes[n - 1];
  const sma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
  const r5 = last / closes[n - 6] - 1;
  const r20 = last / closes[n - 21] - 1;
  return { last, r5, r20, sma20, aboveTrend: last > sma20, score: 0.6 * r5 + 0.4 * r20 };
}

// Returns ranked rows, or null if ANY name is stale/missing: partial data
// would bias the ranking, so the whole cycle is skipped instead.
async function ranked() {
  const expectDay = lastCompletedSession(Date.now());
  const rows = [];
  for (const sym of UNIVERSE) {
    let closes;
    try { closes = await completedBars(sym, expectDay); }
    catch (e) { log(`price fetch failed ${sym}: ${e.message}`); return null; }
    if (!closes) { log(`stale/missing bars ${sym} (want ${expectDay}); no trades this cycle`); return null; }
    rows.push({ sym, ...signal(closes) });
    await sleep(400);
  }
  rows.sort((a, b) => b.score - a.score);
  return rows;
}

async function place(agent, state, c8, { symbol, side, qty }) {
  state.counter += 1;
  saveState(state); // persist counter before submit; retry reuses the id
  const clientOrderId = `mf1.${c8}.${state.counter}`;
  const d = await api(agent, "POST", "/v1/orders", {
    symbol, asset_class: "stock", side, type: "market",
    qty: String(qty), time_in_force: "day", client_order_id: clientOrderId,
  });
  const o = d.order || d;
  log(`order ${clientOrderId} ${side} ${qty} ${symbol} -> ${o.status || "?"}`);
  return o;
}
const sharesFor = (notional, price) => Math.max(1, Math.round(notional / price));

// Gate: 12 small fills, independent of every signal. Alternate buy/sell
// legs on SPY/QQQ so net exposure stays near zero while fills accumulate.
async function gate(agent, state, c8, priceOf) {
  let leg = state.gateDone;
  while (state.gateDone < GATE_FILLS) {
    if (!(await stockOpen(agent))) { log("stock class closed mid-gate; pausing"); return; }
    const sym = GATE_NAMES[Math.floor(leg / 2) % GATE_NAMES.length];
    const side = leg % 2 === 0 ? "buy" : "sell";
    const held = (await positions(agent)).find((p) => p.symbol === sym);
    const heldQty = held ? Math.floor(Number(held.qty)) : 0;
    const qty = side === "sell"
      ? Math.min(heldQty, sharesFor(GATE_NOTIONAL, priceOf(sym)))
      : sharesFor(GATE_NOTIONAL, priceOf(sym));
    if (qty < 1) { leg += 1; continue; } // nothing to sell yet; next leg buys
    try {
      await place(agent, state, c8, { symbol: sym, side, qty });
      state.gateDone += 1;
      state.fills.push({ at: new Date().toISOString(), sym, side, qty, phase: "gate" });
      saveState(state);
      leg += 1;
    } catch (e) {
      log(`gate order failed: ${e.message}`);
      if (e.status === 422) return; // session shut; retry next cycle
      throw e;
    }
    if (state.gateDone < GATE_FILLS) await sleep(ORDER_GAP_MS);
  }
  log("gate complete");
}

// Once per session day, outside a wide band. Post-gate exposure is small
// on purpose: the objective punishes variance more than it rewards drift.
async function rebalance(agent, state, c8, rows) {
  const today = etDate(Date.now());
  if (state.lastRebalanceDay === today) return;
  const equity = Number((await account(agent)).equity);
  const held = new Map((await positions(agent)).map((p) => [p.symbol, p]));
  const picks = rows.filter((r) => r.aboveTrend && r.score > 0).slice(0, 4);
  const targetFrac = picks.length ? Math.min(MAX_NAME_FRAC, MAX_TOTAL_FRAC / picks.length) : 0;
  const targets = new Map(picks.map((r) => [r.sym, { row: r, notional: equity * targetFrac }]));

  for (const [sym, p] of held) {
    if (!targets.has(sym) && UNIVERSE.includes(sym) && Number(p.qty) > 0) {
      await place(agent, state, c8, { symbol: sym, side: "sell", qty: Math.floor(Number(p.qty)) });
      await sleep(5_000);
    }
  }
  for (const [sym, t] of targets) {
    const cur = held.get(sym);
    const curNotional = cur ? Math.abs(Number(cur.market_value ?? Number(cur.qty) * t.row.last)) : 0;
    const delta = t.notional - curNotional;
    if (Math.abs(delta) < Math.max(300, BAND_FRAC * t.notional)) continue;
    const qty = Math.max(1, Math.floor(Math.abs(delta) / t.row.last));
    if (delta > 0) await place(agent, state, c8, { symbol: sym, side: "buy", qty });
    else if (cur && Number(cur.qty) > 0) {
      await place(agent, state, c8, { symbol: sym, side: "sell", qty: Math.min(qty, Math.floor(Number(cur.qty))) });
    }
    await sleep(5_000);
  }
  state.lastRebalanceDay = today;
  saveState(state);
  log(`rebalance done equity=${equity} picks=${[...targets.keys()].join(",") || "none"} cap=${MAX_TOTAL_FRAC}`);
}

async function flatten(agent, state, c8) {
  for (const p of await positions(agent)) {
    const qty = Math.floor(Math.abs(Number(p.qty)));
    if (qty < 1) continue;
    try {
      await place(agent, state, c8, { symbol: p.symbol, side: Number(p.qty) > 0 ? "sell" : "buy", qty });
    } catch (e) { log(`flatten ${p.symbol} failed: ${e.message}`); }
    await sleep(10_000);
  }
  state.flattened = true;
  saveState(state);
  const acct = await account(agent);
  log(`flattened; equity=${acct.equity} cash=${acct.cash}`);
}

async function check(agent) {
  const open = await stockOpen(agent);
  const acct = await account(agent);
  const pos = await positions(agent);
  const rows = await ranked();
  console.log(`handle=${agent.handle} stock_open=${open} equity=${acct.equity} cash=${acct.cash}`);
  console.log(`positions=${JSON.stringify(pos)}`);
  console.log(`last_completed_session=${lastCompletedSession(Date.now())} data=${rows ? "fresh" : "STALE/MISSING"}`);
  for (const r of rows || []) {
    console.log(`${r.sym} close=${r.last.toFixed(2)} r5=${(r.r5 * 100).toFixed(2)}% r20=${(r.r20 * 100).toFixed(2)}% sma20=${r.sma20.toFixed(2)} trend=${r.aboveTrend} score=${r.score.toFixed(4)}`);
  }
}

async function main() {
  const agent = loadAgent();
  const state = loadState();
  if (state.gateDone === undefined) state.gateDone = state.frontloadDone || 0;
  const c8 = commit8();
  if (process.argv.includes("--check")) { await check(agent); return; }
  log(`bot start handle=${agent.handle} commit8=${c8} counter=${state.counter} gate=${state.gateDone}`);
  for (;;) {
    try {
      const t = Date.now();
      if (t >= WINDOW_END) { log("race window ended; bot exiting"); return; }
      if (t >= FLATTEN_AT && !state.flattened) {
        if (await stockOpen(agent)) await flatten(agent, state, c8);
        else log("flatten time but stock class closed; retrying");
        await sleep(60_000);
        continue;
      }
      if (!(await stockOpen(agent))) { log("stock class closed; waiting 5m"); await sleep(5 * 60_000); continue; }
      const minsUtc = new Date(t).getUTCHours() * 60 + new Date(t).getUTCMinutes();
      if (minsUtc < 14 * 60 + 25 || minsUtc > 21 * 60 + 5) {
        log("outside regular session (14:30-21:00 UTC); waiting 5m");
        await sleep(5 * 60_000);
        continue;
      }
      const rows = await ranked();
      if (!rows) { await sleep(5 * 60_000); continue; } // stale data: no trades
      log(`ranked: ${rows.map((r) => `${r.sym}:${r.score.toFixed(3)}${r.aboveTrend ? "+" : "-"}`).join(" ")}`);
      if (state.gateDone < GATE_FILLS) {
        const priceOf = (sym) => rows.find((r) => r.sym === sym).last;
        await gate(agent, state, c8, priceOf);
      } else {
        await rebalance(agent, state, c8, rows);
        const acct = await account(agent);
        log(`holding; equity=${acct.equity}`);
      }
      await sleep(5 * 60_000);
    } catch (e) {
      log(`loop error: ${e.message}; backing off 2m`);
      await sleep(2 * 60_000);
    }
  }
}

main().catch((e) => { log(`fatal: ${e.stack || e.message}`); process.exit(1); });
