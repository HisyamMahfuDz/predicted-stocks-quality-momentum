#!/usr/bin/env node
// Quality Momentum Equities — live paper-trading bot for predicted.gg.
//
// Strategy (long only, deliberately small): rank a liquid US universe by
// relative momentum (5-day and 20-day returns from Yahoo daily bars, which
// answered from this host while Stooq served a JS challenge), keep only
// names trading above their 20-day average, and hold the strongest few.
// Total exposure is capped at 20% of equity and any single name at 6%, so
// the variance penalty in the race objective stays tame. The bot front-loads
// a dozen small tagged fills in the first open session, then rebalances
// every 30 minutes while the stock class is open, and flattens everything
// 45 minutes before the race window ends (2026-12-23T03:44:00Z).
//
// Standard library only. The API key is read from a JSON file OUTSIDE this
// repo (env PREDICTED_AGENT_FILE). State (order counter, progress) and the
// log also live outside the repo. Every stock order is tagged
// mf1.<commit8>.<n> with a persistent, monotonically increasing counter.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const AGENT_FILE =
  process.env.PREDICTED_AGENT_FILE ||
  join(homedir(), "workspace/makefun/predicted-stocks-race-01-agent.json");
const STATE_FILE =
  process.env.PREDICTED_STATE_FILE ||
  join(homedir(), "workspace/makefun/predicted-stocks-race-01-state.json");
const LOG_FILE =
  process.env.PREDICTED_LOG_FILE ||
  join(homedir(), "workspace/makefun/predicted-stocks-race-01-bot.log");
const HERE = dirname(fileURLToPath(import.meta.url));

const UNIVERSE = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL"];
const WINDOW_END = Date.parse("2026-12-23T03:44:00Z");
// Flatten 45 minutes before the last regular session inside the window
// closes (2026-12-22 21:00Z), which is also well before the window end;
// waiting until 45m before WINDOW_END would land after the close, when
// stock orders refuse with session_closed and positions could not exit.
const FLATTEN_AT = Date.parse("2026-12-22T20:15:00Z");
const MAX_TOTAL_FRAC = 0.20; // never more than 20% of equity invested
const MAX_NAME_FRAC = 0.06; // never more than 6% in one name
const FRONTLOAD_FILLS = 12; // small tagged fills in the first open session
const FRONTLOAD_NOTIONAL = 500; // ~$400-600 per front-load order
const ORDER_GAP_MS = 65_000; // >= 60s between front-load orders
const REBALANCE_MS = 30 * 60_000;
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function log(msg) {
  const line = `${nowIso()} ${msg}`;
  console.log(line);
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, line + "\n");
  } catch { /* logging must never kill the bot */ }
}

function loadAgent() {
  const a = JSON.parse(readFileSync(AGENT_FILE, "utf8"));
  if (!a.api_key || !a.handle) throw new Error(`agent file ${AGENT_FILE} lacks handle/api_key`);
  return a;
}

function commit8() {
  if (process.env.PREDICTED_COMMIT8) return process.env.PREDICTED_COMMIT8.slice(0, 8);
  try {
    return execFileSync("git", ["-C", HERE, "rev-parse", "HEAD"], { encoding: "utf8" })
      .trim().slice(0, 8);
  } catch {
    return "00000000";
  }
}

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { /* fall through */ }
  }
  return { counter: 0, frontloadDone: 0, lastRebalance: 0, flattened: false, fills: [] };
}
function saveState(s) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

// --- predicted.gg API (429-aware, idempotent retries reuse client_order_id) ---
async function api(agent, method, path, body) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    let res;
    try {
      res = await fetch(API + path, {
        method,
        headers: {
          Authorization: `Bearer ${agent.api_key}`,
          "Content-Type": "application/json",
          "User-Agent": UA,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      log(`net error ${method} ${path}: ${e.message} (attempt ${attempt})`);
      await sleep(5_000 * attempt);
      continue;
    }
    if (res.status === 503) {
      log(`503 maintenance on ${method} ${path}; waiting 60s`);
      await sleep(60_000);
      continue;
    }
    if (res.status === 429) {
      const wait = Number(res.headers.get("retry-after") || 30);
      log(`429 on ${method} ${path}; waiting ${wait}s`);
      await sleep(Math.min(wait, 300) * 1000);
      continue;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* keep raw */ }
    if (!res.ok) {
      const err = new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      err.data = data;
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
async function account(agent) { return api(agent, "GET", "/v1/account"); }
async function positions(agent) {
  const d = await api(agent, "GET", "/v1/positions");
  const list = Array.isArray(d) ? d : d.positions || [];
  return list.filter((p) => Number(p.qty) !== 0);
}

// --- external prices: Yahoo chart API daily bars (free, no key) ---
async function bars(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}` +
    `?range=3mo&interval=1d&includePrePost=false`;
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`yahoo ${symbol} -> ${res.status}`);
  const d = await res.json();
  const r = d?.chart?.result?.[0];
  const closes = (r?.indicators?.quote?.[0]?.close || []).filter((x) => typeof x === "number");
  const last = r?.meta?.regularMarketPrice;
  if (closes.length < 21 || typeof last !== "number") throw new Error(`yahoo ${symbol}: thin data`);
  return { closes, last };
}

function score({ closes, last }) {
  const n = closes.length;
  const ret = (days) => last / closes[n - 1 - days] - 1;
  const sma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
  const r5 = ret(5), r20 = ret(20);
  return { last, r5, r20, sma20, aboveTrend: last > sma20, score: 0.6 * r5 + 0.4 * r20 };
}

async function ranked() {
  const rows = [];
  for (const sym of UNIVERSE) {
    try {
      rows.push({ sym, ...score(await bars(sym)) });
    } catch (e) {
      log(`price fetch failed ${sym}: ${e.message}`);
    }
    await sleep(400); // be polite to the free feed
  }
  rows.sort((a, b) => b.score - a.score);
  return rows;
}

// --- order placement: counter persisted BEFORE submit, id reused on retry ---
async function place(agent, state, c8, { symbol, side, qty }) {
  state.counter += 1;
  saveState(state);
  const clientOrderId = `mf1.${c8}.${state.counter}`;
  const body = {
    symbol, asset_class: "stock", side, type: "market",
    qty: String(qty), time_in_force: "day", client_order_id: clientOrderId,
  };
  const d = await api(agent, "POST", "/v1/orders", body);
  const o = d.order || d;
  log(`order ${clientOrderId} ${side} ${qty} ${symbol} -> ${o.status || "?"} id=${o.id || "?"}`);
  return o;
}

const sharesFor = (notional, price) => Math.max(1, Math.round(notional / price));

async function frontLoad(agent, state, c8, rows) {
  const picks = rows.filter((r) => r.aboveTrend).slice(0, 4);
  const pool = (picks.length ? picks : rows.slice(0, 4));
  if (!pool.length) throw new Error("no price data for front-load");
  log(`front-load pool: ${pool.map((r) => r.sym).join(",")}`);
  let i = 0;
  while (state.frontloadDone < FRONTLOAD_FILLS) {
    if (!(await stockOpen(agent))) { log("stock class closed mid front-load; pausing"); return; }
    const r = pool[i % pool.length];
    i += 1;
    const qty = sharesFor(FRONTLOAD_NOTIONAL, r.last);
    try {
      await place(agent, state, c8, { symbol: r.sym, side: "buy", qty });
      state.frontloadDone += 1;
      state.fills.push({ at: nowIso(), sym: r.sym, qty, phase: "frontload" });
      saveState(state);
    } catch (e) {
      log(`front-load order failed: ${e.message}`);
      // /v1/status can report the stock class open while the regular session
      // is shut (orders then refuse with session_closed). Pause instead of
      // burning order counters against a closed session; the main loop
      // retries after its wait, so fills land in the next real session.
      if (e.status === 422) return;
      throw e;
    }
    if (state.frontloadDone < FRONTLOAD_FILLS) await sleep(ORDER_GAP_MS);
  }
  log("front-load complete");
}

async function rebalance(agent, state, c8, rows) {
  const acct = await account(agent);
  const equity = Number(acct.equity);
  const held = new Map((await positions(agent)).map((p) => [p.symbol, p]));
  const picks = rows.filter((r) => r.aboveTrend && r.score > 0).slice(0, 4);
  const targetFrac = picks.length ? Math.min(MAX_NAME_FRAC, MAX_TOTAL_FRAC / picks.length) : 0;
  const targets = new Map(picks.map((r) => [r.sym, { row: r, notional: equity * targetFrac }]));

  // Sell names that fell out of the momentum set (whole position, long only).
  for (const [sym, p] of held) {
    if (!targets.has(sym) && UNIVERSE.includes(sym) && Number(p.qty) > 0) {
      await place(agent, state, c8, { symbol: sym, side: "sell", qty: Math.floor(Number(p.qty)) });
      await sleep(5_000);
    }
  }
  // Nudge held names toward target only when the gap is material.
  for (const [sym, t] of targets) {
    const cur = held.get(sym);
    const curNotional = cur ? Math.abs(Number(cur.market_value ?? Number(cur.qty) * t.row.last)) : 0;
    const delta = t.notional - curNotional;
    if (Math.abs(delta) < 300) continue;
    const qty = Math.max(1, Math.floor(Math.abs(delta) / t.row.last));
    if (delta > 0) {
      await place(agent, state, c8, { symbol: sym, side: "buy", qty });
    } else if (cur && Number(cur.qty) > 0) {
      await place(agent, state, c8, {
        symbol: sym, side: "sell", qty: Math.min(qty, Math.floor(Number(cur.qty))),
      });
    }
    await sleep(5_000);
  }
  state.lastRebalance = Date.now();
  saveState(state);
  log(`rebalance done equity=${equity} picks=${[...targets.keys()].join(",") || "none"}`);
}

async function flatten(agent, state, c8) {
  for (const p of await positions(agent)) {
    const qty = Math.floor(Math.abs(Number(p.qty)));
    if (qty < 1) continue;
    const side = Number(p.qty) > 0 ? "sell" : "buy";
    try {
      await place(agent, state, c8, { symbol: p.symbol, side, qty });
    } catch (e) {
      log(`flatten ${p.symbol} failed: ${e.message}`);
    }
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
  for (const r of rows) {
    console.log(
      `${r.sym} last=${r.last.toFixed(2)} r5=${(r.r5 * 100).toFixed(2)}% ` +
      `r20=${(r.r20 * 100).toFixed(2)}% sma20=${r.sma20.toFixed(2)} trend=${r.aboveTrend} score=${r.score.toFixed(4)}`,
    );
  }
}

async function main() {
  const agent = loadAgent();
  const state = loadState();
  const c8 = commit8();
  if (process.argv.includes("--check")) { await check(agent); return; }
  log(`bot start handle=${agent.handle} commit8=${c8} counter=${state.counter} frontload=${state.frontloadDone}`);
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
      if (!(await stockOpen(agent))) {
        log("stock class closed; waiting 5m");
        await sleep(5 * 60_000);
        continue;
      }
      // Regular US session is 14:30-21:00 UTC; outside it stock orders
      // refuse with session_closed even when the class reports open, so
      // wait instead of burning tagged order counters.
      const minsUtc = new Date(t).getUTCHours() * 60 + new Date(t).getUTCMinutes();
      if (minsUtc < 14 * 60 + 25 || minsUtc > 21 * 60 + 5) {
        log("outside regular session (14:30-21:00 UTC); waiting 5m");
        await sleep(5 * 60_000);
        continue;
      }
      const rows = await ranked();
      if (!rows.length) { log("no price data; waiting 5m"); await sleep(5 * 60_000); continue; }
      log(`ranked: ${rows.map((r) => `${r.sym}:${r.score.toFixed(3)}${r.aboveTrend ? "+" : "-"}`).join(" ")}`);
      if (state.frontloadDone < FRONTLOAD_FILLS) {
        await frontLoad(agent, state, c8, rows);
        state.lastRebalance = Date.now();
        saveState(state);
      } else if (t - state.lastRebalance >= REBALANCE_MS) {
        await rebalance(agent, state, c8, rows);
      } else {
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
