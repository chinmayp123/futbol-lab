// lib — shared data + model layer for Futbol Lab (the competition comes from competition.mjs).
// Both the CLI (cli.mjs) and the desktop widget (widget/) import from here, so the
// fetching, odds, predictions, keeper-saves model, and betting reads live in ONE place.
// Everything here returns plain data — no terminal ANSI, no DOM — so any front end can use it.

import { get as storeGet, set as storeSet } from "./store.mjs";
import { fotmobXG, fotmobTeamRates, fetchFotmobFixtures, fotmobPlayerSOT, fotmobMatchday, fotmobPitch, fotmobRecentForm, recentMatches, SCORER_SCALE } from "./fotmob.mjs";
import { eloRating } from "./eloratings.mjs";
import { actionPublicBetting } from "./actionnetwork.mjs";
import { fanduelProps } from "./fanduel.mjs";
import { COMP, isPhaseSlug, compMeta, clubLeague, groupRules, readConfig } from "./competition.mjs";
import { teamMatch, fold } from "./teams.mjs";

// every competition-specific id lives in competition.mjs — repoint the tool there, not here
export const BASE = `https://site.api.espn.com/apis/site/v2/sports/soccer/${COMP.espn}`;
const STANDINGS_URL = `https://site.api.espn.com/apis/v2/sports/soccer/${COMP.espn}/standings`;
const SPORT_BASE = `https://api.the-odds-api.com/v4/sports/${COMP.oddsApiSport}`;
const ODDS_BASE = `${SPORT_BASE}/odds`;

// Optional live-odds key (The Odds API). Read from env or a gitignored config file next to
// this module — never hard-coded, so the public repo stays clean.
function loadOddsKey() {
  if (process.env.ODDS_API_KEY) return process.env.ODDS_API_KEY.trim();
  return (readConfig().oddsApiKey || "").trim() || null;
}
export const ODDS_KEY = loadOddsKey();

export async function getJSON(url) {
  const res = await fetch(url, { headers: { "User-Agent": "futbol-lab" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

export const scoreboard = () => getJSON(`${BASE}/scoreboard`);
export const scoreboardOn = (yyyymmdd) => getJSON(`${BASE}/scoreboard?dates=${yyyymmdd}`);
// one call for a whole date span (ESPN accepts YYYYMMDD-YYYYMMDD) — cheaper than a fetch per day
// when the picker window spans weeks between matchdays. On 2026-09-28 ESPN started answering every
// ranged query with a 400 (every league, past spans too) while whole months (dates=YYYYMM) still
// worked — so a failed range falls back to the months it spans, trimmed to the span, and skips the
// ranged call for an hour rather than paying a dead request on every pass.
let rangeDownUntil = 0;
export async function scoreboardRange(from, to) {
  let err = null;
  if (Date.now() >= rangeDownUntil) {
    try { return await getJSON(`${BASE}/scoreboard?dates=${from}-${to}&limit=300`); } catch (e) { err = e; rangeDownUntil = Date.now() + 3600e3; }
  }
  const months = [];
  for (let y = +from.slice(0, 4), m = +from.slice(4, 6); y * 100 + m <= +to.slice(0, 6); m === 12 ? (y++, m = 1) : m++) months.push(`${y}${String(m).padStart(2, "0")}`);
  const boards = await Promise.all(months.map((mo) => getJSON(`${BASE}/scoreboard?dates=${mo}&limit=300`).catch(() => null)));
  if (!boards.some(Boolean)) throw err || new Error(`ESPN scoreboard unreachable for ${from}-${to}`);
  const day = (iso) => iso.slice(0, 10).replace(/-/g, "");
  const events = boards.flatMap((b) => b?.events || []).filter((ev) => day(ev.date) >= from && day(ev.date) <= to);
  return { ...boards.find(Boolean), events };
}
export const summary = (id) => getJSON(`${BASE}/summary?event=${id}`);
export const allStandings = () => getJSON(STANDINGS_URL);

// YYYYMMDD for `daysAhead` days from today
export function ymd(daysAhead = 0) {
  const d = new Date(Date.now() + daysAhead * 86400000);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

// implied win % for each outcome, vig-stripped to sum to 100 (ESPN pickcenter shape)
export function impliedProbs(odds) {
  if (!odds || odds.homeTeamOdds?.moneyLine == null) return null;
  const ml2p = (ml) => (ml == null ? 0 : ml > 0 ? 100 / (ml + 100) : -ml / (-ml + 100));
  const raw = [ml2p(odds.homeTeamOdds.moneyLine), ml2p(odds.drawOdds?.moneyLine), ml2p(odds.awayTeamOdds?.moneyLine)];
  const sum = raw.reduce((a, b) => a + b, 0) || 1;
  return raw.map((p) => Math.round((p / sum) * 100));
}

export const ml2prob = (ml) => (ml == null ? null : ml > 0 ? 100 / (ml + 100) : -ml / (-ml + 100));
export const fmtAmerican = (ml) => (ml == null ? "-" : ml > 0 ? `+${ml}` : `${ml}`);

// --- The Odds API: live multi-book odds (FanDuel + best-of-book line shopping) ---
// The ONE feed that costs anything: 500 credits a month on the free tier, and the key is SHARED with
// Pick Six. The widget polls every 30s, and with a 2-minute cache an open widget spent ~120 credits an
// hour (2 for the events list + 2 for the tracked game's props every 2 minutes) — that is what emptied
// the month on 2026-09-08, not the morning card, which never touches this API. Lines do not move that
// fast: before kickoff 30 min, in play 5 min, and a finished game never again. An exhausted quota (or
// a refused key) is remembered for the process, so nothing further is spent on it.
export const oddsState = { remaining: null, exhausted: false, error: null };
const ODDS_TTL = { pre: 30 * 60e3, in: 5 * 60e3, post: 6 * 3600e3 };
export const oddsTtlFor = (state) => ODDS_TTL[state] ?? ODDS_TTL.pre;
async function oddsRefused(res) {
  let msg = ""; try { msg = (await res.json())?.message || ""; } catch { /* no body */ }
  oddsState.error = `Odds API HTTP ${res.status}` + (msg ? " — " + msg : "");
  // a spent free key answers 401 "API key is not valid"; a real quota message is 401/429 too
  if (res.status === 401 || res.status === 429) oddsState.exhausted = true;
  return new Error(oddsState.error);
}
let _oddsCache = { at: 0, events: null };
export async function fetchOddsEvents(ttl = ODDS_TTL.pre) {
  if (!ODDS_KEY) return null;
  const now = Date.now();
  if (_oddsCache.events && now - _oddsCache.at < ttl) return _oddsCache.events;
  if (oddsState.exhausted) return _oddsCache.events; // whatever we last saw, or null
  const url = `${ODDS_BASE}/?apiKey=${ODDS_KEY}&regions=us&markets=h2h,totals&oddsFormat=american`;
  const res = await fetch(url, { headers: { "User-Agent": "futbol-lab" } });
  if (!res.ok) throw await oddsRefused(res);
  _oddsCache = { at: now, events: await res.json() };
  oddsState.remaining = res.headers.get("x-requests-remaining");
  return _oddsCache.events;
}

// --- player props (The Odds API per-event endpoint) ---
// Real book markets, de-vigged. No saves/corners market exists for soccer; the props that
// DO exist are goal-scorer, shots, shots-on-target, assists, cards. We pull scorer + SoT.
// Cached per event (2 min) to respect the free-tier quota. Player props may require a paid
// plan — on a free key the request can 401/422, which we swallow (section just stays empty).
const PROP_MARKETS = "player_goal_scorer_anytime,player_shots_on_target";
const _propCache = new Map(); // oddsEventId -> { at, data }
const bestPrice = (arr) => arr.reduce((b, x) => (b == null || x.price > b.price ? x : b), null);
// the book the user actually bets on — shown first; others only flagged when they beat it
export const PRIMARY_BOOK = "fanduel";

// pick the primary book's price for a side, plus the best elsewhere and whether it beats primary
function priceView(side) {
  const fd = side.find((x) => x.book === PRIMARY_BOOK);
  const best = bestPrice(side);
  return {
    primary: fd ? fmtAmerican(fd.price) : null,
    primaryRaw: fd ? fd.price : null,
    best: best ? fmtAmerican(best.price) : null,
    bestBook: best?.book || null,
    bestRaw: best ? best.price : null,
    beats: best && fd ? best.price > fd.price : !!best && !fd, // another book wins (or FD absent)
    implied: fd ? ml2prob(fd.price) : best ? ml2prob(best.price) : null,
  };
}

// fair probability of side A, by de-vigging each book's two-sided price then averaging
function devigPair(sideA, sideB) {
  const mapB = new Map(sideB.map((x) => [x.book, x.price]));
  const probs = [];
  for (const a of sideA) {
    const bp = mapB.get(a.book);
    if (bp == null) continue;
    const pa = ml2prob(a.price), pb = ml2prob(bp);
    if (pa == null || pb == null) continue;
    probs.push(pa / (pa + pb)); // multiplicative de-vig
  }
  return probs.length ? probs.reduce((x, y) => x + y, 0) / probs.length : null;
}

function parsePlayerProps(ev) {
  if (!ev || !ev.bookmakers) return { scorers: [], sot: [] };
  const scorerAgg = new Map();  // player -> { player, yes:[], no:[] }
  const sotAgg = new Map();     // `player|line` -> { player, line, over:[], under:[] }
  for (const bk of ev.bookmakers) {
    for (const mk of bk.markets || []) {
      if (mk.key === "player_goal_scorer_anytime") {
        for (const o of mk.outcomes || []) {
          const p = o.description || o.name;
          if (!p) continue;
          const rec = scorerAgg.get(p) || { player: p, yes: [], no: [] };
          rec[/^no$/i.test(o.name) ? "no" : "yes"].push({ book: bk.key, price: o.price });
          scorerAgg.set(p, rec);
        }
      } else if (mk.key === "player_shots_on_target") {
        for (const o of mk.outcomes || []) {
          const p = o.description;
          if (!p) continue;
          const key = `${p}|${o.point}`;
          const rec = sotAgg.get(key) || { player: p, line: o.point, over: [], under: [] };
          rec[/under/i.test(o.name) ? "under" : "over"].push({ book: bk.key, price: o.price });
          sotAgg.set(key, rec);
        }
      }
    }
  }
  const scorers = [...scorerAgg.values()]
    .map((r) => ({ player: r.player, prob: devigPair(r.yes, r.no), price: priceView(r.yes), twoSided: r.no.length > 0 }))
    .filter((s) => s.price.primary || s.price.best)
    .sort((a, b) => (b.prob ?? b.price.implied ?? 0) - (a.prob ?? a.price.implied ?? 0))
    .slice(0, 6);
  const sot = [...sotAgg.values()]
    .map((r) => ({ player: r.player, line: r.line, fairOver: devigPair(r.over, r.under), price: priceView(r.over) }))
    .filter((s) => (s.price.primary || s.price.best) && s.fairOver != null)
    .sort((a, b) => b.fairOver - a.fairOver)
    .slice(0, 6);
  return { scorers, sot };
}

export async function fetchPlayerProps(oddsEventId, ttl = ODDS_TTL.pre) {
  if (!ODDS_KEY || !oddsEventId) return null;
  const now = Date.now();
  const hit = _propCache.get(oddsEventId);
  if (hit && now - hit.at < ttl) return hit.data;
  if (oddsState.exhausted) return hit ? hit.data : null;
  const url = `${SPORT_BASE}/events/${oddsEventId}/odds?apiKey=${ODDS_KEY}&regions=us&markets=${PROP_MARKETS}&oddsFormat=american`;
  const res = await fetch(url, { headers: { "User-Agent": "futbol-lab" } });
  if (!res.ok) throw await oddsRefused(res);
  oddsState.remaining = res.headers.get("x-requests-remaining");
  const data = parsePlayerProps(await res.json());
  _propCache.set(oddsEventId, { at: now, data });
  return data;
}

// strict club match (teams.mjs) — see the note there on why substrings were a bug
export const teamsMatch = (a, b) => teamMatch(a, b);

// find the odds-API event matching an ESPN match, build a per-outcome book comparison
export function matchOdds(events, homeName, awayName) {
  if (!events) return null;
  const ev = events.find(
    (e) =>
      (teamsMatch(e.home_team, homeName) && teamsMatch(e.away_team, awayName)) ||
      (teamsMatch(e.home_team, awayName) && teamsMatch(e.away_team, homeName))
  );
  if (!ev) return null;
  const outcomes = { home: [], draw: [], away: [] };
  for (const bk of ev.bookmakers || []) {
    const m = (bk.markets || []).find((mk) => mk.key === "h2h");
    if (!m) continue;
    for (const o of m.outcomes || []) {
      const slot = teamsMatch(o.name, ev.home_team) ? "home"
        : teamsMatch(o.name, ev.away_team) ? "away"
        : /draw/i.test(o.name) ? "draw" : null;
      if (slot) outcomes[slot].push({ book: bk.key, price: o.price });
    }
  }
  const book = (slot, key) => outcomes[slot].find((x) => x.book === key);
  const best = (slot) => outcomes[slot].reduce((b, x) => (b == null || x.price > b.price ? x : b), null);
  const live = new Date(ev.commence_time).getTime() < Date.now();
  return { ev, outcomes, book, best, live, swapped: teamsMatch(ev.away_team, homeName) };
}

export function findEvent(events, query) {
  const q = String(query).toLowerCase();
  return events.find((ev) =>
    ev.id === query ||
    ev.competitions[0].competitors.some(
      (t) =>
        t.team.displayName.toLowerCase().includes(q) ||
        (t.team.abbreviation || "").toLowerCase() === q
    )
  );
}

export const statMap = (team) =>
  Object.fromEntries((team.statistics || []).map((s) => [s.name, s.displayValue]));

// --- math helpers for the model ---
export function poissonCdf(k, lambda) {
  if (k < 0) return 0;
  let term = Math.exp(-lambda), sum = term;
  for (let i = 1; i <= k; i++) { term *= lambda / i; sum += term; }
  return sum;
}
export function poissonPmf(k, lambda) {
  if (k < 0) return 0;
  let t = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) t *= lambda / i;
  return t;
}
export function probToAmerican(p) {
  if (!(p > 0) || p >= 1) return null;
  return p > 0.5 ? Math.round((-p / (1 - p)) * 100) : Math.round(((1 - p) / p) * 100);
}
export function matchMinute(st) {
  if (st?.type?.name === "STATUS_HALFTIME") return 45;
  if (st?.type?.state === "post") return 90;
  if (st?.type?.state !== "in") return null;
  const m = /(\d+)/.exec(st.displayClock || st.type?.shortDetail || "");
  return m ? Number(m[1]) : null;
}

// live pace vs pre-match prior: how much to believe the in-game rate after `elapsed` minutes.
// A 30-minute half-life — 10' in the prior carries 75%, at half time it's 40%, at 90' 25% — so
// a keeper with 0 saves after 8 minutes projects near his pre-match number, not 0.0.
const paceWeight = (elapsed) => elapsed / (elapsed + 30);
const blendRate = (liveRate, priorTotal, elapsed, FT) => {
  if (priorTotal == null || !(priorTotal >= 0)) return liveRate;
  const w = paceWeight(elapsed);
  return w * liveRate + (1 - w) * (priorTotal / FT);
};

// model-derived saves line for a keeper (no book offers this market — model estimate only).
// `prior` = the pre-match projected full-match saves for this keeper, when we have one.
export function keeperSaveLine(saves, minute, state, line = null, prior = null) {
  const FT = 95;
  if (state === "post") { const l = line ?? centreLine(saves); return { proj: saves, settled: true, over: saves > l, line: l }; }
  if (minute == null) return null;
  const elapsed = Math.max(minute, 10);
  const rate = blendRate(saves / elapsed, prior, elapsed, FT);
  const remMin = Math.max(0, FT - minute);
  const lambdaRem = rate * remMin;
  const proj = saves + lambdaRem;
  if (line == null) line = centreLine(proj);   // no book offers keeper saves — centre on the projection
  const need = Math.ceil(line) - saves;
  const pOver = need <= 0 ? 1 : 1 - poissonCdf(need - 1, lambdaRem);
  return { proj, lambdaRem, pOver, need, line, settled: false };
}

// a half-goal line centred on a projection, so the O/U it prices is actually a close call.
// Fixed lines made the read useless: every game showed "over 9.5" whatever the projection, and a
// keeper projected 6.8 saves showed "over 2.5 · 98%" — true, and worth nothing.
export const centreLine = (v) => Math.max(0.5, Math.floor(Number(v) || 0) + 0.5);

// model-derived corners line per side + total O/U. Corners per side ARE real live data
// (ESPN box score); there's no corners betting market in the feed, so the O/U is a model
// estimate. Extrapolate each side's corner rate to full time; price the total via Poisson.
// `prior` = { home, away } pre-match projected corners per side, when we have them.
export function cornersModel(hC, aC, minute, state, line = null, prior = null) {
  const FT = 95;
  if (state === "post") { const total = hC + aC; const l = line ?? centreLine(total); return { settled: true, home: hC, away: aC, total, over: total > l, line: l }; }
  if (minute == null) return null; // pre-match: no corners yet
  const elapsed = Math.max(minute, 10);
  const remMin = Math.max(0, FT - minute);
  const rateH = blendRate(hC / elapsed, prior?.home, elapsed, FT);
  const rateA = blendRate(aC / elapsed, prior?.away, elapsed, FT);
  const projH = hC + rateH * remMin;
  const projA = aC + rateA * remMin;
  const lambdaRemTotal = (rateH + rateA) * remMin;
  // no book corners market in the free feeds, so the line follows the projection
  if (line == null) line = centreLine(projH + projA);
  const need = Math.ceil(line) - (hC + aC);
  const pOver = need <= 0 ? 1 : 1 - poissonCdf(need - 1, lambdaRemTotal);
  return { settled: false, home: hC, away: aC, projH, projA, totalProj: projH + projA, pOver, need, line, odds: probToAmerican(pOver) };
}

// Dixon–Coles low-score dependence correction (rho ≈ -0.05): independent Poisson under-counts
// 0-0/1-1 draws and over-counts 1-0/0-1. Applied only pre-kickoff (0-0), where it's the proper
// full-match scoreline; once goals are in, the in-play rates already carry the dependence.
const DC_RHO = -0.05;
function dcTau(fh, fa, lamH, lamA) {
  if (fh === 0 && fa === 0) return 1 - lamH * lamA * DC_RHO;
  if (fh === 0 && fa === 1) return 1 + lamH * DC_RHO;
  if (fh === 1 && fa === 0) return 1 + lamA * DC_RHO;
  if (fh === 1 && fa === 1) return 1 - DC_RHO;
  return 1;
}
export function outcomeProbs(remLamH, remLamA, hScore, aScore) {
  const pre = hScore === 0 && aScore === 0;
  let pH = 0, pD = 0, pA = 0;
  for (let i = 0; i <= 10; i++)
    for (let j = 0; j <= 10; j++) {
      let p = poissonPmf(i, remLamH) * poissonPmf(j, remLamA);
      const fh = hScore + i, fa = aScore + j;
      if (pre) p *= dcTau(fh, fa, remLamH, remLamA);
      if (fh > fa) pH += p; else if (fh < fa) pA += p; else pD += p;
    }
  const s = pH + pD + pA || 1;
  return [pH / s, pD / s, pA / s];
}

export function impliedFromOdds(sum, liveOdds) {
  if (liveOdds) {
    const sH = liveOdds.swapped ? "away" : "home", sA = liveOdds.swapped ? "home" : "away";
    const price = (slot) => liveOdds.book(slot, "fanduel")?.price;
    const raw = [price(sH), price("draw"), price(sA)].map(ml2prob);
    if (raw[0] != null) { const s = raw.reduce((a, b) => a + (b || 0), 0) || 1; return raw.map((p) => (p || 0) / s); }
  }
  const odds = (sum.pickcenter || sum.odds || [])[0];
  if (odds && odds.homeTeamOdds?.moneyLine != null) {
    const raw = [ml2prob(odds.homeTeamOdds.moneyLine), ml2prob(odds.drawOdds?.moneyLine), ml2prob(odds.awayTeamOdds?.moneyLine)];
    const s = raw.reduce((a, b) => a + (b || 0), 0) || 1;
    return raw.map((p) => (p || 0) / s);
  }
  return null;
}

// --- venue conditions (World Cup 2026 host stadiums; clubs get nothing here): altitude (m) + a heat-risk index (0 mild → 3
// extreme), allowing for air-conditioned/retractable roofs. Matched loosely by name/city. ---
const VENUES = [
  { k: /lumen|seattle/i, alt: 5, heat: 0 },
  { k: /gillette|foxboro|boston/i, alt: 90, heat: 1 },
  { k: /lincoln financial|philadelphia/i, alt: 12, heat: 2 },
  { k: /metlife|rutherford|new jersey|new york/i, alt: 5, heat: 2 },
  { k: /at&t|arlington|dallas/i, alt: 150, heat: 1 },     // retractable roof + AC
  { k: /nrg|houston/i, alt: 15, heat: 1 },                 // retractable roof + AC
  { k: /arrowhead|kansas city/i, alt: 270, heat: 3 },
  { k: /mercedes-benz|atlanta/i, alt: 320, heat: 1 },      // retractable roof + AC
  { k: /hard rock|miami/i, alt: 2, heat: 3 },
  { k: /levi'?s|santa clara|san francisco|bay/i, alt: 9, heat: 2 },
  { k: /sofi|inglewood|los angeles/i, alt: 30, heat: 0 },  // covered
  { k: /bmo|toronto/i, alt: 80, heat: 1 },
  { k: /bc place|vancouver/i, alt: 3, heat: 0 },           // retractable roof
  { k: /azteca|banorte|mexico city|ciudad de m/i, alt: 2240, heat: 1 },
  { k: /akron|guadalajara|zapopan/i, alt: 1566, heat: 2 },
  { k: /bbva|monterrey/i, alt: 500, heat: 3 },
];
function venueInfo(name, city) {
  const s = `${name || ""} ${city || ""}`;
  return VENUES.find((v) => v.k.test(s)) || null;
}
const HEAT_LABEL = ["mild", "warm", "hot", "extreme heat"];

// per-match physical conditions from the schedule + venue: rest days for each side, and the
// venue's altitude/heat. Returns a small λ tilt for the disadvantaged side (capped, since the
// effect is real but noisy) plus display fields. Best-effort; null if data is missing.
export async function matchConditions(ev, homeRef, awayRef) {
  try {
    const v = ev.competitions[0].venue;
    const venue = venueInfo(v?.fullName, v?.address?.city);
    const fixtures = await fetchFotmobFixtures();
    const curMs = new Date(ev.date).getTime();
    const restFor = (ref) => {
      if (!fixtures?.length || !curMs) return null;
      const played = fixtures.filter((f) => f.utcTime && new Date(f.utcTime).getTime() < curMs - 36e5 &&
        (teamsMatch(f.home.name, ref.name) || teamsMatch(f.away.name, ref.name)));
      if (!played.length) return null;
      played.sort((a, b) => new Date(b.utcTime) - new Date(a.utcTime));
      return Math.max(0, Math.round((curMs - new Date(played[0].utcTime).getTime()) / 864e5));
    };
    const restH = restFor(homeRef), restA = restFor(awayRef);
    // tilt: altitude saps pace for both sides; a short-rest side relative to the opponent is tilted down
    let tH = 1, tA = 1;
    if (venue && venue.alt >= 1500) { tH *= 0.96; tA *= 0.96; }
    if (venue && venue.heat >= 3) { tH *= 0.98; tA *= 0.98; }
    if (restH != null && restA != null) {
      if (restH <= 3 && restA - restH >= 2) tH *= 0.97;
      if (restA <= 3 && restH - restA >= 2) tA *= 0.97;
    }
    if (!venue && restH == null && restA == null) return null;
    return {
      venue: venue ? { name: v?.fullName || "", alt: venue.alt, heat: venue.heat, heatLabel: HEAT_LABEL[venue.heat] } : null,
      home: { restDays: restH }, away: { restDays: restA },
      tilt: { home: tH, away: tA },
    };
  } catch {
    return null;
  }
}

// model score prediction: run-of-play once live, market-implied pre-match.
// realXG (FotMob, optional) replaces the shot proxy with true cumulative xG when present.
// cond (optional) applies a small fatigue/altitude/heat tilt to expected goals.
// rating (optional, national teams only — nationPrior()) is the Elo + form prior, blended pre-match.
export function scorePrediction(ev, sum, liveOdds, realXG = null, priors = null, cond = null, goalsBias = 1, rating = null) {
  const comp = ev.competitions[0];
  const home = comp.competitors.find((t) => t.homeAway === "home");
  const away = comp.competitors.find((t) => t.homeAway === "away");
  const st = comp.status, state = st.type.state;
  if (state === "post") return null;
  const minute = matchMinute(st);
  const hScore = Number(home.score) || 0, aScore = Number(away.score) || 0;
  const FT = 95, AVG_TEAM = 1.35;
  const n = (v) => parseFloat(v) || 0;

  const teams = sum.boxscore?.teams || [];
  const hs = statMap(teams.find((t) => t.team.id === home.team.id) || teams[0] || {});
  const as = statMap(teams.find((t) => t.team.id === away.team.id) || teams[1] || {});
  const haveStats = Object.keys(hs).length > 0;
  const xg = (s) => n(s.shotsOnTarget) * 0.33 + Math.max(0, n(s.totalShots) - n(s.shotsOnTarget)) * 0.04;

  let remLamH, remLamA, basis;
  if (state === "in" && haveStats && minute != null && minute > 0) {
    const elapsed = Math.max(minute, 1), remMin = Math.max(0, FT - minute);
    const w = Math.min(1, elapsed / 70);
    const priorRem = AVG_TEAM * (remMin / 90);
    const useReal = realXG && typeof realXG.home?.xg === "number";
    const cumH = useReal ? realXG.home.xg : xg(hs);
    const cumA = useReal ? realXG.away.xg : xg(as);
    remLamH = w * ((cumH / elapsed) * remMin) + (1 - w) * priorRem;
    remLamA = w * ((cumA / elapsed) * remMin) + (1 - w) * priorRem;
    basis = useReal ? "run of play · real xG" : "run of play";
  } else {
    const probs = impliedFromOdds(sum, liveOdds);
    const odds = (sum.pickcenter || sum.odds || [])[0];
    const remMin = state === "pre" ? 90 : Math.max(0, FT - (minute ?? 0));
    const total = (Number(odds?.overUnder) || 2.7) * (remMin / 90);
    const sup = probs ? 2.2 * (probs[0] - probs[2]) * (remMin / 90) : 0;
    remLamH = Math.max(0.05, (total + sup) / 2);
    remLamA = Math.max(0.05, (total - sup) / 2);
    basis = "from market";
    // national teams: blend in the Elo + form prior (nationPrior, MODEL.md §1). With a market line it
    // takes a minority share — the market still knows more than a rating does. With none (most of
    // Leagues C and D) it replaces what used to be a flat 50/50 split of 2.7 goals, which called
    // Gibraltar v Malta and Spain v Gibraltar the same game.
    if (rating && state === "pre") {
      const w = probs ? RATING_WEIGHT : 1;
      remLamH = (1 - w) * remLamH + w * rating.lamH;
      remLamA = (1 - w) * remLamA + w * rating.lamA;
      basis = probs ? "market + Elo" : "Elo rating · no market";
    }
    // blend in each team's Round 1 xG form (FotMob) so the pregame line reflects how they
    // actually played, not just the market — market gets the majority weight (1 game is noisy)
    if (priors && state === "pre") {
      remLamH = 0.55 * remLamH + 0.45 * priors.home;
      remLamA = 0.55 * remLamA + 0.45 * priors.away;
      basis = rating ? `${basis} + R1 form` : "market + R1 form";
    }
    // goal-expectation calibration (pregame only): scale the line toward the realized scoring
    // environment so the model stops over-firing Unders / Draws / BTTS-No. 1.0 = no change. The
    // factor is learned from settled Total legs in betlog.goalsBias() and threaded in by the caller.
    if (state === "pre" && goalsBias && goalsBias !== 1) {
      remLamH *= goalsBias; remLamA *= goalsBias;
      basis += ` · cal ×${goalsBias.toFixed(2)}`;
    }
  }

  // conditions tilt (altitude/heat/rest fatigue) — small, capped
  if (cond && cond.home && cond.away) { remLamH *= cond.home; remLamA *= cond.away; }
  const expH = hScore + remLamH, expA = aScore + remLamA;
  const [wH, wD, wA] = outcomeProbs(remLamH, remLamA, hScore, aScore);
  const early = state === "pre" || (minute != null && minute < 25);
  // derived predictions (live-aware): goals already scored are certain, only the remaining
  // expectation is random.  BTTS = each team scores ≥1 by full time.
  const scored = hScore + aScore;
  const pHomeScore = hScore >= 1 ? 1 : 1 - Math.exp(-remLamH);
  const pAwayScore = aScore >= 1 ? 1 : 1 - Math.exp(-remLamA);
  const pBTTS = pHomeScore * pAwayScore;
  const needOver = Math.max(0, 3 - scored);
  const pOver25 = needOver === 0 ? 1 : 1 - poissonCdf(needOver - 1, remLamH + remLamA);
  // displayed scoreline = the MOST LIKELY exact score (the mode of each side's goal distribution,
  // = floor of expected goals), NOT each side rounded independently. Rounding both up inflated the
  // shown total above the expected total, so "predicted 2-1" could sit next to an Under 2.5 pick.
  // The mode keeps the scoreline consistent with the win % and totals (e.g. 1.66/0.84 -> 1-0).
  return { basis, early, ph: Math.floor(expH), pa: Math.floor(expA), expH, expA, wH, wD, wA, pBTTS, pOver25, remLamH, remLamA };
}

// betting model: run-of-play dominance vs market price → considerations (bet + reasoning).
// realXG (FotMob, optional) feeds true xG into the dominance index and the goals reads.
export function bettingModel(ev, sum, liveOdds, realXG = null, prediction = null) {
  const comp = ev.competitions[0];
  const home = comp.competitors.find((t) => t.homeAway === "home");
  const away = comp.competitors.find((t) => t.homeAway === "away");
  const st = comp.status;
  const halftime = st.type.name === "STATUS_HALFTIME";
  const teams = sum.boxscore?.teams || [];
  const hs = statMap(teams.find((t) => t.team.id === home.team.id) || teams[0] || {});
  const as = statMap(teams.find((t) => t.team.id === away.team.id) || teams[1] || {});
  if (!Object.keys(hs).length) return null;
  const n = (v) => parseFloat(v) || 0;
  const hScore = Number(home.score) || 0, aScore = Number(away.score) || 0;
  const HA = home.team.abbreviation, AA = away.team.abbreviation;

  const xg = (s) => n(s.shotsOnTarget) * 0.33 + Math.max(0, n(s.totalShots) - n(s.shotsOnTarget)) * 0.04;
  const hX = typeof realXG?.home?.xg === "number" ? realXG.home.xg : xg(hs);
  const aX = typeof realXG?.away?.xg === "number" ? realXG.away.xg : xg(as);
  const combinedX = hX + aX;

  const share = (h, a) => { const t = h + a; return t ? h / t : 0.5; };
  const weights = [
    [hX, aX, 0.40],
    [n(hs.shotsOnTarget), n(as.shotsOnTarget), 0.25],
    [n(hs.totalShots), n(as.totalShots), 0.15],
    [n(hs.possessionPct), n(as.possessionPct), 0.10],
    [n(hs.wonCorners), n(as.wonCorners), 0.10],
  ];
  const hDom = Math.round(weights.reduce((acc, [h, a, w]) => acc + share(h, a) * w, 0) * 100);
  const aDom = 100 - hDom;
  const domLeader = hDom >= aDom ? { abbr: HA, dom: hDom, side: "home" } : { abbr: AA, dom: aDom, side: "away" };

  let mkt = null;
  if (liveOdds) {
    const sH = liveOdds.swapped ? "away" : "home";
    const sA = liveOdds.swapped ? "home" : "away";
    const price = (slot) => liveOdds.book(slot, "fanduel")?.price;
    const pH = price(sH), pD = price("draw"), pA = price(sA);
    const raw = [pH, pD, pA].map(ml2prob);
    const sum2 = raw.reduce((x, y) => x + (y || 0), 0) || 1;
    mkt = {
      home: { price: pH, prob: Math.round((raw[0] / sum2) * 100) },
      draw: { price: pD, prob: Math.round((raw[1] / sum2) * 100) },
      away: { price: pA, prob: Math.round((raw[2] / sum2) * 100) },
    };
  }

  const recs = [];
  const leadByScore = hScore === aScore ? null : hScore > aScore ? "home" : "away";
  const domSide = domLeader.side, domAbbr = domLeader.abbr, domPct = domLeader.dom;
  const totalShots = n(hs.totalShots) + n(as.totalShots);
  const priceFor = (side) => (mkt ? `${fmtAmerican(mkt[side].price)} (${mkt[side].prob}%)` : "no live price");

  // looser thresholds at halftime — a full half of evidence and the 2nd-half market resets
  const domT = halftime ? 55 : 60, domStrongT = halftime ? 62 : 67;
  const whenLabel = halftime ? "first half" : "so far";
  // the scoreline model's win prob for the dominant side — gates the "to win" lean so it can
  // never contradict the win bar (a side dominating but trailing late may have ~no real chance)
  const WIN_FLOOR = 0.25;
  const domWin = prediction ? (domSide === "home" ? prediction.wH : prediction.wA) : null;
  if (domPct >= domT && leadByScore !== domSide && (domWin == null || domWin >= WIN_FLOOR)) {
    recs.push({
      conf: domPct >= domStrongT ? "Strong lean" : "Lean",
      bet: `${domAbbr} to win @ ${priceFor(domSide)}`,
      text:
        `${domAbbr} to win the match @ ${priceFor(domSide)} — controlling the game (${domPct}%, xG edge) ` +
        `but ${leadByScore ? "trailing" : "level"}${domWin != null ? `; scoreline model still gives them ${Math.round(domWin * 100)}%` : ""}. The run of play says they're the better side and haven't been rewarded yet.`,
    });
  } else if (domPct >= domT && leadByScore !== domSide && domWin != null && domWin < WIN_FLOOR) {
    // dominant but trailing late — the scoreline model says the comeback is unlikely, so this is
    // information, not a win lean (prevents the old "back TUR" vs "PAR 63%" contradiction)
    recs.push({
      conf: "Low value",
      bet: `${domAbbr} on top but unlikely to recover — model ${Math.round(domWin * 100)}%`,
      text:
        `${domAbbr} are controlling (${domPct}%) but trailing with little time/xG left — the scoreline ` +
        `model gives them only ${Math.round(domWin * 100)}%. Run-of-play dominance without enough runway; not a win lean.`,
    });
  } else if (domPct >= domT - 3 && leadByScore === domSide) {
    recs.push({
      conf: "Low value",
      bet: `${domAbbr} win — fair but priced in (${priceFor(domSide)})`,
      text: `${domAbbr} are both ahead and on top — the price (${priceFor(domSide)}) already reflects it. Fair, but little edge left.`,
    });
  }

  // goals + BTTS reads from the model probabilities (live-aware). Directional — no live
  // totals/BTTS market on the free tier — but they keep a read on the board at halftime.
  const scored = hScore + aScore;
  const bothScored = hScore >= 1 && aScore >= 1;
  if (prediction) {
    const ov = Math.round(prediction.pOver25 * 100);
    if (prediction.pOver25 >= 0.56 && scored <= 2) {
      recs.push({ conf: prediction.pOver25 >= 0.66 ? "Strong lean" : "Lean", bet: `Over 2.5 goals — model ${ov}%`,
        text: `Over 2.5 goals — model ${ov}% (${combinedX.toFixed(2)} combined xG ${whenLabel}, ${scored} scored). Directional.` });
    } else if (prediction.pOver25 <= 0.42) {
      recs.push({ conf: "Lean", bet: `Under 2.5 goals — model ${100 - ov}%`,
        text: `Under 2.5 goals — model ${100 - ov}% (sterile run of play, ${combinedX.toFixed(2)} combined xG ${whenLabel}). Directional.` });
    }
    const bt = Math.round(prediction.pBTTS * 100);
    if (!bothScored && prediction.pBTTS >= 0.55) {
      recs.push({ conf: prediction.pBTTS >= 0.66 ? "Strong lean" : "Lean", bet: `Both teams to score — model ${bt}%`,
        text: `Both teams to score (Yes) — model ${bt}%; both sides creating (${hX.toFixed(2)} / ${aX.toFixed(2)} xG) and ${bothScored ? "both have scored" : "not both on the board yet"}. Directional.` });
    } else if (!bothScored && prediction.pBTTS <= 0.38) {
      recs.push({ conf: "Lean", bet: `Both teams to score: No — model ${100 - bt}%`,
        text: `BTTS No — model ${100 - bt}%; one side offers little going forward (${hX.toFixed(2)} / ${aX.toFixed(2)} xG). Directional.` });
    }
  }
  if (!recs.length) {
    recs.push({
      conf: "No edge",
      bet: "No clear edge — sit this one out",
      text: "Even contest with no clear trend-vs-price gap — nothing stands out. Sit this one out.",
    });
  }

  return { recs, domLeader, hDom, aDom, hX, aX, combinedX, HA, AA, hScore, aScore };
}

// pre-match picks derived from the score prediction (the prediction is market-based before
// kickoff, so these are fair-value reads, not a claimed edge — labeled honestly).
export function prematchPicks(p, HA, AA) {
  const picks = [];
  const total = p.expH + p.expA;
  const favIsHome = p.wH >= p.wA;
  const favAbbr = favIsHome ? HA : AA;
  const favProb = Math.round((favIsHome ? p.wH : p.wA) * 100);
  // a national-team game with no line is priced by the Elo prior alone — say so rather than claim a
  // market read, and say there's nothing to judge it against
  const src = /no market/.test(p.basis || "") ? "Pre-match read off the Elo rating — no market line to judge it against, display-only." : "Pre-match read off the market line — fair value, not an edge.";

  // match result
  if (favProb >= 60) {
    picks.push({
      conf: favProb >= 70 ? "Strong lean" : "Lean",
      bet: `${favAbbr} to win — model ${favProb}%`,
      text: `${favAbbr} projected to win (model ${favProb}%, predicted ${p.ph}–${p.pa}). ${src}`,
    });
  } else {
    picks.push({
      conf: "Lean",
      bet: `Tight — double chance ${favAbbr}/Draw`,
      text: `No clear favourite (model ${favAbbr} ${favProb}%, predicted ${p.ph}–${p.pa}). Double chance ${favAbbr}/Draw is the safer pre-match lean.`,
    });
  }

  // total goals
  if (total >= 2.7) {
    picks.push({ conf: "Lean", bet: `Over 2.5 goals — proj ${total.toFixed(1)}`, text: `Model projects ${total.toFixed(1)} total goals (${p.ph}–${p.pa}) → Over 2.5 lean.` });
  } else if (total <= 2.1) {
    picks.push({ conf: "Lean", bet: `Under 2.5 goals — proj ${total.toFixed(1)}`, text: `Model projects ${total.toFixed(1)} total goals (${p.ph}–${p.pa}) → Under 2.5 lean.` });
  }

  // both teams to score
  if (p.expH >= 0.9 && p.expA >= 0.9) {
    picks.push({ conf: "Lean", bet: `Both teams to score — proj ${p.expH.toFixed(1)} / ${p.expA.toFixed(1)}`, text: `Both sides project ~1+ goal (${p.expH.toFixed(1)} / ${p.expA.toFixed(1)}) → BTTS lean.` });
  }
  return picks;
}

// --- structured views (no ANSI / no DOM) for any front end ---

// pregame projections from each team's Round 1 form (FotMob): expected corners O/U,
// keeper-saves O/U, and xG priors to blend into the scoreline. null if rates unavailable.
export async function pregameProjections(home, away) {
  const [hr, ar] = await Promise.all([fotmobTeamRates(home), fotmobTeamRates(away)]);
  if (!hr || !ar) return null;
  const mean = (a, b) => (a + b) / 2;
  // attack = blend of xG created and goals actually scored; defence = xG + goals conceded.
  // goals capture finishing/overperformance (a 7-1 lifts attack); falls back to xG if no goals.
  const att = (r) => mean(r.xgFor, r.goalsFor ?? r.xgFor);
  const def = (r) => mean(r.xgAgainst, r.goalsAgainst ?? r.xgAgainst);
  // only one game has been played, so regularize each rate toward a tournament prior
  // (50/50) — keeps a single 0-corner game from producing a nonsensical projection
  const shrink = (v, prior) => (v + prior) / 2;
  // corners: each side's expected count is the average of its own (shrunk) attacking rate and
  // the opponent's (shrunk) conceding rate; total drives an O/U 9.5 via Poisson
  const cH = mean(shrink(hr.cornersFor, 5), shrink(ar.cornersAgainst, 5));
  const cA = mean(shrink(ar.cornersFor, 5), shrink(hr.cornersAgainst, 5));
  const cTotal = cH + cA, cLine = centreLine(cTotal);
  const pOverC = 1 - poissonCdf(Math.floor(cLine), cTotal);
  // keeper saves: expected shots-on-target faced minus expected goals conceded (xG proxy)
  const sotFacedH = mean(shrink(ar.sotFor, 4), shrink(hr.sotAgainst, 4));
  const sotFacedA = mean(shrink(hr.sotFor, 4), shrink(ar.sotAgainst, 4));
  const gaH = mean(shrink(ar.xgFor, 1.3), shrink(hr.xgAgainst, 1.3));
  const gaA = mean(shrink(hr.xgFor, 1.3), shrink(ar.xgAgainst, 1.3));
  const savesH = Math.max(0, sotFacedH - gaH), savesA = Math.max(0, sotFacedA - gaA);
  const sLineH = centreLine(savesH), sLineA = centreLine(savesA);
  // projected shots + shots on target per side (own attacking rate vs opponent conceding rate)
  const shotsH = mean(shrink(hr.shotsFor, 12), shrink(ar.shotsAgainst, 12));
  const shotsA = mean(shrink(ar.shotsFor, 12), shrink(hr.shotsAgainst, 12));
  const sotH = mean(shrink(hr.sotFor, 4), shrink(ar.sotAgainst, 4));
  const sotA = mean(shrink(ar.sotFor, 4), shrink(hr.sotAgainst, 4));
  const pOverSH = 1 - poissonCdf(Math.floor(sLineH), savesH), pOverSA = 1 - poissonCdf(Math.floor(sLineA), savesA);
  return {
    basis: `recent form (${Math.max(hr.games, ar.games)}g · ${[...new Set([...(hr.competitions || []), ...(ar.competitions || [])])].slice(0, 2).join(", ") || "all comps"})`,
    shots: { home: { shots: shotsH, sot: sotH }, away: { shots: shotsA, sot: sotA } },
    corners: { home: cH, away: cA, total: cTotal, line: cLine, pOver: pOverC, odds: probToAmerican(pOverC) },
    saves: {
      home: { proj: savesH, line: sLineH, pOver: pOverSH, odds: probToAmerican(pOverSH) },
      away: { proj: savesA, line: sLineA, pOver: pOverSA, odds: probToAmerican(pOverSA) },
    },
    // attack/defence strength blends xG with REAL goals scored/conceded, so a team that has
    // actually been banging them in (or leaking) moves the scoreline prior — not just chance
    // quality. Each side's prior = its attack vs the opponent's defence.
    xgPrior: { home: mean(att(hr), def(ar)), away: mean(att(ar), def(hr)) },
  };
}

// one match → a complete plain-data view (scores, stats, odds, prediction, recs, keepers, events)
export function buildMatchView(ev, sum, liveOdds, realXG = null, publicBetting = null, priors = null, conditions = null, goalsBias = 1, rating = null) {
  const comp = ev.competitions[0];
  const home = comp.competitors.find((t) => t.homeAway === "home");
  const away = comp.competitors.find((t) => t.homeAway === "away");
  const st = comp.status, state = st.type.state;
  const minute = matchMinute(st);
  const halftime = st.type.name === "STATUS_HALFTIME";

  const statusText = halftime ? "HALFTIME"
    : state === "in" ? `LIVE ${st.displayClock || st.type.shortDetail || ""}`.trim()
    : state === "post" ? "FULL TIME"
    : new Date(ev.date).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });

  const teamObj = (t) => ({
    id: t.team.id, name: t.team.displayName, abbr: t.team.abbreviation, league: clubLeague(t.team.displayName),
    score: state === "pre" ? null : Number(t.score) || 0,
    logo: t.team.logo || (t.team.logos && t.team.logos[0]?.href) || null,
    color: t.team.color ? `#${t.team.color}` : null,
    altColor: t.team.alternateColor ? `#${t.team.alternateColor}` : null,
    // penalty-shootout score — ESPN puts it on the competitor when a knockout game goes to pens
    shoot: t.shootoutScore != null ? Number(t.shootoutScore) : null,
  });

  // stats
  const teams = sum.boxscore?.teams || [];
  const hs = statMap(teams.find((t) => t.team.id === home.team.id) || teams[0] || {});
  const as = statMap(teams.find((t) => t.team.id === away.team.id) || teams[1] || {});
  const pct = (v) => `${Math.round(parseFloat(v || 0) * 100)}%`;
  let possession = null, stats = [];
  if (Object.keys(hs).length) {
    possession = { home: parseFloat(hs.possessionPct || "50"), away: parseFloat(as.possessionPct || "50"), homeAbbr: home.team.abbreviation, awayAbbr: away.team.abbreviation };
    const rows = [
      ["Shots (on target)", `${hs.totalShots} (${hs.shotsOnTarget})`, `${as.totalShots} (${as.shotsOnTarget})`, hs.totalShots, as.totalShots],
      ["Corners", hs.wonCorners, as.wonCorners, hs.wonCorners, as.wonCorners],
      ["Fouls / Offsides", `${hs.foulsCommitted} / ${hs.offsides}`, `${as.foulsCommitted} / ${as.offsides}`, hs.foulsCommitted, as.foulsCommitted],
      ["Yellow / Red", `${hs.yellowCards} / ${hs.redCards}`, `${as.yellowCards} / ${as.redCards}`, hs.yellowCards, as.yellowCards],
      ["Passes (acc)", `${hs.totalPasses} (${pct(hs.passPct)})`, `${as.totalPasses} (${pct(as.passPct)})`, hs.totalPasses, as.totalPasses],
      ["Tkl/Int/Clr", `${hs.totalTackles}/${hs.interceptions}/${hs.effectiveClearance}`, `${as.totalTackles}/${as.interceptions}/${as.effectiveClearance}`, hs.totalTackles, as.totalTackles],
    ];
    for (const [label, hv, av, hn, an] of rows) {
      if (hv == null || String(hv).includes("undefined")) continue;
      stats.push({ label, home: String(hv), away: String(av), homeLeads: Number(hn) > Number(an), awayLeads: Number(an) > Number(hn) });
    }
  }

  // odds (live multi-book if a key is set, else ESPN pre-match opening line)
  let odds = null;
  if (liveOdds) {
    const slotHome = liveOdds.swapped ? "away" : "home";
    const slotAway = liveOdds.swapped ? "home" : "away";
    const fd = (slot) => liveOdds.book(slot, "fanduel");
    const fdML = [fd(slotHome)?.price, fd("draw")?.price, fd(slotAway)?.price];
    const raw = fdML.map(ml2prob);
    const sumP = raw.reduce((a, b) => a + (b || 0), 0) || 1;
    const complete = raw.every((p) => p != null); // a suspended side can't be de-vigged around
    const probs = raw.map((p) => (p == null || !complete ? null : Math.round((p / sumP) * 100)));
    const mk = (slot, i) => {
      const b = liveOdds.best(slot);
      return {
        ml: fmtAmerican(fdML[i]), prob: probs[i],
        best: b ? fmtAmerican(b.price) : null, bestBook: b ? b.book : null, beatsFd: b ? b.book !== "fanduel" : false,
      };
    };
    odds = { source: liveOdds.live ? "live" : "pre", reqLeft: oddsState.remaining,
      home: mk(slotHome, 0), draw: mk("draw", 1), away: mk(slotAway, 2) };
  } else if (publicBetting?.fanduel) {
    // real FanDuel moneyline via Action Network (free, no Odds API quota)
    const f = publicBetting.fanduel;
    const complete = [f.home, f.draw, f.away].every((c) => c && c.ml != null);
    const cell = (c) => ({ ml: fmtAmerican(c.ml), prob: complete ? c.prob : null });
    odds = { source: "fanduel-an", home: cell(f.home), draw: cell(f.draw), away: cell(f.away) };
  } else {
    const o = (sum.pickcenter || sum.odds || [])[0];
    if (o && o.homeTeamOdds?.moneyLine != null) {
      const raw = [ml2prob(o.homeTeamOdds.moneyLine), ml2prob(o.drawOdds?.moneyLine), ml2prob(o.awayTeamOdds?.moneyLine)];
      const sumP = raw.reduce((a, b) => a + (b || 0), 0) || 1;
      const probs = raw.map((p) => (p == null ? null : Math.round((p / sumP) * 100)));
      odds = { source: "pre-espn", provider: o.provider?.name || "book",
        home: { ml: fmtAmerican(o.homeTeamOdds.moneyLine), prob: probs[0] },
        draw: { ml: fmtAmerican(o.drawOdds?.moneyLine), prob: probs[1] },
        away: { ml: fmtAmerican(o.awayTeamOdds?.moneyLine), prob: probs[2] } };
    }
  }

  // corners per side + model total O/U (per-side counts are real live data)
  let corners = null;
  if (Object.keys(hs).length) {
    const hC = parseInt(hs.wonCorners || 0, 10) || 0;
    const aC = parseInt(as.wonCorners || 0, 10) || 0;
    corners = cornersModel(hC, aC, minute, state, null, priors?.corners ? { home: priors.corners.home, away: priors.corners.away } : null);
  }

  // prediction + recommended bets — run-of-play model once live, market-based pre-match
  const prediction = scorePrediction(ev, sum, liveOdds, realXG, priors?.xgPrior, conditions?.tilt, goalsBias, rating);
  const model = bettingModel(ev, sum, liveOdds, realXG, prediction);
  let recs = model ? model.recs : [];
  let recsBasis = model ? "run of play" : null;
  if ((!recs || !recs.length) && prediction && state !== "post") {
    recs = prematchPicks(prediction, home.team.abbreviation, away.team.abbreviation);
    recsBasis = "pre-match model";
  }
  const dominance = model ? { leader: model.domLeader.abbr, pct: model.domLeader.dom } : null;

  // model-vs-market gap (live only): where the run-of-play model's win prob diverges from
  // the de-vigged market price. A divergence signal, NOT a guaranteed edge.
  let valueEdges = null;
  if (prediction && state !== "post" && odds && odds.home?.prob != null) {
    const dec = (mlStr) => { const ml = Number(mlStr); if (!ml) return null; return ml > 0 ? ml / 100 + 1 : 100 / -ml + 1; };
    // half-Kelly stake (fraction of bankroll), capped at 5% — full Kelly is too aggressive and
    // large model "edges" are usually model error, not real value
    const kelly = (p, d) => { if (!d || d <= 1) return 0; const b = d - 1; return Math.min(0.05, Math.max(0, (b * p - (1 - p)) / b / 2)); };
    valueEdges = [
      { label: home.team.abbreviation, model: prediction.wH, mkt: odds.home.prob / 100, ml: odds.home.ml },
      { label: "Draw", model: prediction.wD, mkt: odds.draw?.prob != null ? odds.draw.prob / 100 : null, ml: odds.draw?.ml },
      { label: away.team.abbreviation, model: prediction.wA, mkt: odds.away?.prob != null ? odds.away.prob / 100 : null, ml: odds.away?.ml },
    ].filter((s) => s.mkt != null).map((s) => { const d = dec(s.ml); return { ...s, edge: s.model - s.mkt, dec: d, kelly: kelly(s.model, d) }; })
      .sort((a, b) => b.edge - a.edge);
  }

  // keepers with model saves line
  const keepers = [];
  for (const r of sum.rosters || []) {
    const abbr = r.team?.id === home.team.id ? home.team.abbreviation
      : r.team?.id === away.team.id ? away.team.abbreviation : r.team?.abbreviation || "";
    for (const p of r.roster || []) {
      if (p.position?.abbreviation !== "G") continue;
      const ps = Object.fromEntries((p.stats || []).map((s) => [s.name, s.value]));
      if (!ps.appearances) continue;
      const saves = ps.saves ?? 0;
      const side = r.team?.id === home.team.id ? "home" : r.team?.id === away.team.id ? "away" : null;
      const ln = keeperSaveLine(saves, minute, state, null, side && priors?.saves ? priors.saves[side]?.proj : null);
      keepers.push({
        abbr, name: p.athlete?.displayName || "?", saves, ga: ps.goalsConceded ?? 0, faced: ps.shotsFaced ?? 0,
        line: ln ? (ln.settled ? { settled: true, over: ln.over, value: ln.line }
          : { settled: false, proj: ln.proj, pOver: ln.pOver, need: ln.need, value: ln.line, odds: probToAmerican(ln.pOver) })
          : null,
      });
    }
  }

  // group standings for this match's group
  let group = null;
  const g = sum.standings?.groups?.[0];
  if (g?.standings?.entries?.length) {
    const stat = (e, nm) => (e.stats || []).find((s) => s.name === nm)?.displayValue ?? "";
    const teamName = (t) => (typeof t === "string" ? t : t?.displayName || t?.name || "?");
    const here = new Set([home.team.displayName, away.team.displayName]);
    const entries = [...g.standings.entries]
      .sort((a, b) => Number(stat(a, "rank")) - Number(stat(b, "rank")))
      .map((e) => ({
        rank: Number(stat(e, "rank")), name: teamName(e.team), gp: stat(e, "gamesPlayed"),
        record: stat(e, "overall"), gd: stat(e, "pointDifferential"), pts: stat(e, "points"),
        highlight: here.has(teamName(e.team)),
      }));
    group = { header: g.header || "Group", entries };
  }

  // penalty-shootout kicks (best-effort): ESPN's live shootout event naming isn't documented,
  // so match any keyEvent that mentions a shootout and infer scored/missed from the text. If a
  // shootout uses a shape we don't recognise, this stays empty and the UI just shows the totals.
  const shootoutKicks = [];
  for (const e of sum.keyEvents || []) {
    const t = `${e.type?.text || ""} ${e.text || ""}`.toLowerCase();
    if (!t.includes("shootout")) continue;
    const scored = !/(miss|saved|save\b|post|crossbar|off target|wide|over the bar)/.test(t);
    shootoutKicks.push({
      teamAbbr: e.team?.id === home.team.id ? home.team.abbreviation : e.team?.id === away.team.id ? away.team.abbreviation : "",
      scored,
      player: (e.participants || [])[0]?.athlete?.displayName || "",
    });
  }

  // events (goals, cards, subs)
  const events = (sum.keyEvents || [])
    .filter((e) => {
      const t = (e.type?.text || "").toLowerCase();
      if (t.includes("delay")) return false;
      return ["goal", "card", "substitution", "penalty", "kickoff", "halftime", "end"].some((k) => t.includes(k));
    })
    // every event: the widget draws a full-match timeline from these
    .map((e) => ({
      min: e.clock?.displayValue || "",
      type: e.type?.text || "",
      teamAbbr: e.team?.id === home.team.id ? home.team.abbreviation : e.team?.id === away.team.id ? away.team.abbreviation : "",
      players: (e.participants || []).map((p) => p.athlete?.displayName).filter(Boolean).join(", "),
    }));

  // the Plays tab: ESPN's text commentary, every line (same summary call — no extra request)
  const plays = buildPlays(sum, home, away);

  // real xG (FotMob) for display — team totals (incl. xGOT / big chances) + top per-player
  const xg = realXG && typeof realXG.home?.xg === "number"
    ? {
        source: realXG.source || "fotmob",
        home: realXG.home, away: realXG.away, players: (realXG.players || []).slice(0, 6),
        xgot: realXG.xgot || null, bigChances: realXG.bigChances || null, bigChancesMissed: realXG.bigChancesMissed || null,
      }
    : null;
  // live pressure series, top performers, recent form — all from the same FotMob fetch
  const momentum = realXG?.momentum?.length ? realXG.momentum : null;
  const topPlayers = realXG?.topPlayers || null;
  const form = realXG?.form || null;

  // knockout round tag (season.slug is the phase slug — "league-phase" / "group-stage" — until the
  // knockouts, then the round slug). Two-legged ties carry ESPN's leg marker.
  const slug = ev.season?.slug || "";
  const leg = comp.leg?.value ? { n: Number(comp.leg.value), label: comp.leg.displayValue || `Leg ${comp.leg.value}` } : null;
  const round = !isPhaseSlug(slug)
    ? { slug, label: `${KO_LABEL[slug] || slug.replace(/-/g, " ")}${leg ? ` · ${leg.label}` : ""}`, knockout: true, leg }
    : null;

  // advance probability (knockout, unfinished only): a 90-minute draw doesn't eliminate anyone —
  // it goes to extra time/pens — so fold wD into each side. The draw is split by relative
  // strength, but shrunk hard toward a coin flip (x0.4) because ET/pens are far closer to
  // 50/50 than regulation: legs tire, pens are near-random, favourites lose most of their edge.
  // Two-legged ties: a single leg decides nothing (the 2nd leg would need the aggregate), so the
  // advance bar only shows on one-off ties (WC knockouts, the UCL final).
  let advance = null;
  if (round && !leg && prediction && state !== "post") {
    const strength = prediction.wH + prediction.wA > 0 ? prediction.wH / (prediction.wH + prediction.wA) : 0.5;
    const etH = 0.5 + (strength - 0.5) * 0.4;
    advance = { home: prediction.wH + prediction.wD * etH, away: prediction.wA + prediction.wD * (1 - etH) };
  }

  return {
    id: ev.id, state, halftime, minute, statusText, venue: comp.venue?.fullName || "",
    date: ev.date, round, advance, shootoutKicks: shootoutKicks.length ? shootoutKicks : null,
    home: teamObj(home), away: teamObj(away),
    possession, stats, xg, momentum, topPlayers, form, odds, prediction, recs, recsBasis, dominance, valueEdges,
    publicBetting: publicBetting || null, pregameProj: priors || null, conditions: conditions || null, keepers, corners, group, events, plays,
  };
}

// ── PLAY-BY-PLAY: ESPN's `commentary` (one entry per action, ~120–400 a match) as plain rows,
// newest first. FotMob's page only embeds goals/cards/subs; its text commentary is behind the gated
// API this app doesn't call, so ESPN is the source. Best-effort: a missing or odd shape → [].
//
// kind comes from `play.type.type` first (ESPN's slugs, seen 2026-10-20: goal, shot-on-target,
// shot-off-target, shot-blocked, yellow-card, red-card, substitution, foul, handball,
// corner-awarded, offside, kickoff, start-2nd-half, halftime, end-regular-time, start-delay,
// end-delay; penalty-* and var-* by prefix). Lines with no `play` (added-time notices, "First Half
// ends", "Match ends") — or a slug not listed — fall back to the text, checked in this order:
//   /^goal!|own goal/ → goal · /^penalty|penalty conceded/ → penalty (scored → goal) · /\bVAR\b|video review/ → var
//   /^attempt saved/ → save · /^attempt (missed|blocked)|hits the (post|bar)|crossbar/ → shot
//   /shown the (yellow|red) card|second yellow/ → card · /^substitution/ → sub
//   /^foul by|wins a free kick|^handball|dangerous play/ → foul · /^corner,/ → corner
//   /^offside,/ → offside · /^match ends/ → end · /half ends|half-time|halftime/ → half
//   /half begins|^kick-?off/ → kickoff · anything else → other
// A "saved" shot is its own kind because it's the keeper's moment; a goal is never a "save".
function playKind(slug, text) {
  const s = String(slug || "").toLowerCase(), t = String(text || "").toLowerCase();
  if (s) {
    if (s.startsWith("penalty")) return /scored/.test(s) ? "goal" : "penalty";
    if (s.startsWith("own-goal") || s.startsWith("goal")) return "goal";
    if (s.startsWith("var")) return "var";
    if (s === "shot-on-target" || s === "shot-saved") return "save";
    if (s.startsWith("shot") || s === "hit-woodwork") return "shot";
    if (s.endsWith("-card")) return "card";
    if (s === "substitution") return "sub";
    if (s === "foul" || s === "handball" || s === "free-kick") return "foul";
    if (s.startsWith("corner")) return "corner";
    if (s === "offside") return "offside";
    if (s === "kickoff" || s.startsWith("start-") && !s.endsWith("delay")) return "kickoff";
    if (s === "halftime" || s === "end-period" || s === "end-extra-time-first-half") return "half";
    if (s === "end-regular-time" || s === "full-time" || s === "end-match" || s === "end-extra-time") return "end";
    if (s.endsWith("delay")) return "other";
  }
  if (/^goal!|own goal/.test(t)) return "goal";
  if (/^penalty|penalty conceded/.test(t)) return /scored|converts/.test(t) ? "goal" : "penalty";
  if (/\bvar\b|video review/.test(t)) return "var";
  if (/^attempt saved/.test(t)) return "save";
  if (/^attempt (missed|blocked)|hits the (post|bar|left post|right post)|crossbar/.test(t)) return "shot";
  if (/shown the (yellow|red) card|second yellow/.test(t)) return "card";
  if (/^substitution/.test(t)) return "sub";
  if (/^foul by|wins a free kick|^handball|dangerous play/.test(t)) return "foul";
  if (/^corner,/.test(t)) return "corner";
  if (/^offside,/.test(t)) return "offside";
  if (/^match ends/.test(t)) return "end";
  if (/half ends|half-time|halftime/.test(t)) return "half";
  if (/half begins|^kick-?off/.test(t)) return "kickoff";
  return "other";
}
// "45'+2'" → { base: 45, add: 2 }; "" → null
function parseMinute(dv) {
  const mm = String(dv || "").match(/(\d+)\s*'?\s*(?:\+\s*(\d+))?/);
  return mm ? { base: Number(mm[1]), add: Number(mm[2] || 0) } : null;
}
export function buildPlays(sum, home, away) {
  try {
    const list = Array.isArray(sum?.commentary) ? sum.commentary : [];
    if (!list.length) return [];
    const hId = String(home.team.id), aId = String(away.team.id);
    // team attribution by ESPN id. Commentary's own `play.team` carries only a displayName (no id,
    // seen 2026-10-20), so the id comes from the keyEvent with the same play id; failing that, the
    // name goes through teams.mjs — never a substring test (rule 3).
    const keyIds = new Set(), keyTeam = new Map(), keyClocks = new Map();
    for (const e of sum.keyEvents || []) {
      if (e?.id == null) continue;
      keyIds.add(String(e.id));
      if (e.team?.id != null) keyTeam.set(String(e.id), String(e.team.id));
      const slug = e.type?.type || "";
      keyClocks.set(`${slug}|${e.clock?.displayValue || ""}`, true);
    }
    const hasEnd = (sum.keyEvents || []).some((e) => /^end-|full-time/.test(e?.type?.type || "") && !/delay/.test(e.type.type));
    const sideOf = (play) => {
      const id = play?.team?.id != null ? String(play.team.id) : keyTeam.get(String(play?.id));
      if (id === hId) return "home";
      if (id === aId) return "away";
      const nm = play?.team?.displayName || play?.team?.name;
      if (!nm) return null;
      const h = teamMatch(nm, home.team.displayName), a = teamMatch(nm, away.team.displayName);
      return h && !a ? "home" : a && !h ? "away" : null;
    };
    // ESPN's sequence is the true order; the numeric key carries the period so the second half's
    // "45'" kickoff sorts after the first half's "45'+3'". Lines with no play inherit the period
    // (and, when they have no clock, the key) of the line before them.
    const rows = list.map((c, i) => (c && typeof c === "object" ? { c, seq: Number.isFinite(Number(c?.sequence)) ? Number(c.sequence) : i } : null))
      .filter(Boolean).sort((x, y) => x.seq - y.seq);
    let period = 1, lastSort = 0;
    const out = [];
    for (const { c, seq } of rows) {
      const play = c.play || null;
      const text = String(c.text || play?.text || "").trim();
      if (!text) continue;
      if (Number(play?.period?.number) > 0) period = Number(play.period.number);
      const dv = c.time?.displayValue || play?.clock?.displayValue || "";
      const mn = parseMinute(dv);
      const sort = mn ? period * 10000 + mn.base * 100 + mn.add : lastSort;
      lastSort = sort;
      const kind = playKind(play?.type?.type, text);
      const side = play ? sideOf(play) : null;
      // key moments: a play that is also a keyEvent; the half/full-time lines carry no play id, so
      // they're key when a halftime / end keyEvent stands at the same clock (or, for "Match ends", at all)
      const key = (play?.id != null && keyIds.has(String(play.id)))
        || (kind === "half" && (keyClocks.has(`halftime|${dv}`) || keyClocks.has(`end-regular-time|${dv}`) || keyClocks.has(`end-period|${dv}`)))
        || (kind === "end" && hasEnd);
      out.push({
        seq, minute: dv, sort, period, kind, text,
        teamAbbr: side === "home" ? home.team.abbreviation : side === "away" ? away.team.abbreviation : "",
        side,
        players: (play?.participants || []).map((p) => p?.athlete?.displayName).filter(Boolean),
        key: !!key,
      });
    }
    return out.reverse(); // newest first
  } catch {
    return [];
  }
}

// carry FotMob's shot (id + xG) onto the matching ESPN shot line: same side, same player, within a
// minute. Player names go through teams.mjs's fold (accents, punctuation) and must be EQUAL — full
// name, or the surname as a whole token when no other shooter on that side shares it. Never a
// substring test: "Lukás Provod" must not pick up a "Provodnik". Each FotMob shot links once.
// No pitch / no shots → the plays are returned untouched.
export function linkPlaysToShots(plays, pitch) {
  const shots = pitch?.shots || [];
  if (!Array.isArray(plays) || !plays.length || !shots.length) return plays;
  const toks = (s) => fold(s).split(" ").filter(Boolean);
  // token order is ignored (ESPN has "Nene Dorgeles" where FotMob has "Dorgeles Nene"), so a full name is its sorted tokens
  const full = (s) => toks(s).sort().join(" ");
  const sur = (s) => toks(s).pop() || "";
  const used = new Set();
  for (const p of plays) {
    if (!["goal", "shot", "save"].includes(p.kind) || !p.side || !p.players?.length) continue;
    const mn = parseMinute(p.minute);
    if (!mn) continue;
    const at = mn.base + mn.add, who = p.players[0];
    const mine = shots.filter((s) => s.side === p.side && !used.has(s.id));
    // the surname fallback only when exactly one shooter on that side has it
    const sideShooters = new Map(shots.filter((s) => s.side === p.side).map((s) => [full(s.player), sur(s.player)]));
    const surnameUnique = [...sideShooters.values()].filter((t) => t === sur(who)).length === 1;
    const byName = mine.filter((s) => full(s.player) === full(who) || (surnameUnique && sur(s.player) === sur(who)));
    let best = null, bestD = 2;
    for (const s of byName) {
      if (s.min == null) continue;
      const d = Math.abs(Number(s.min) + Number(s.minAdded || 0) - at);
      if (d <= 1 && d < bestD) { best = s; bestD = d; }
    }
    if (best) { used.add(best.id); p.shotId = best.id; p.xg = Math.round(best.xg * 1000) / 1000; }
  }
  return plays;
}

// goal rates whose own 1X2 puts the same gap between home and away as the market does, at the
// market's total. Bisection — the gap rises with supremacy.
//
// Why not the old one-liner (supremacy = 2.2 × (pH − pA))? That is a straight line through a curve,
// and it flattens favourites: a market 70 points apart (about 80% v 10%) came back out of the
// Poisson as 73% v 8%. Over the first 361 graded calls the sides the scorecard put at 60–70% won
// 77% of the time and its 10–20% outcomes came in 9% — the model was scoring WORSE than the line it
// was copying. Re-run on those same games this mapping takes the 1X2 Brier from 0.548 to 0.544
// (−0.004 ± 0.004: a known distortion removed, not yet a significant gain; the Premier League alone
// got slightly worse). scorePrediction keeps its own 2.2 for now — that one is the pick path, and
// changing it changes the card.
function ratesForMarket(pH, pA, total) {
  const split = (sup) => [Math.max(0.05, (total + sup) / 2), Math.max(0.05, (total - sup) / 2)];
  const gap = pH - pA;
  let lo = -total, hi = total;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2, [h, a] = split(mid), [wH, , wA] = outcomeProbs(h, a, 0, 0);
    if (wH - wA < gap) lo = mid; else hi = mid;
  }
  return split((lo + hi) / 2);
}
// the de-vigged line a call was made against, kept next to the call so the scorecard can score the
// market on the same games. Without it "is the model better than the bookmaker?" has no answer —
// which is exactly where the first 361 calls left it. null unless all three prices were there.
const marketLine = (pH, pD, pA) => (pH > 0 && pD > 0 && pA > 0 ? { pH, pD, pA } : null);

// quick market-based predicted scoreline for a match, from an odds-API event's consensus
// h2h + totals lines. Cheap enough to run for every row in the picker. null if no odds.
function marketPrediction(oddsEv, homeName) {
  if (!oddsEv) return null;
  const homeP = [], drawP = [], awayP = [];
  let totalLine = null;
  for (const bk of oddsEv.bookmakers || []) {
    const h2h = (bk.markets || []).find((m) => m.key === "h2h");
    if (h2h) {
      let ph, pd, pa;
      for (const o of h2h.outcomes || []) {
        if (/draw/i.test(o.name)) pd = ml2prob(o.price);
        else if (teamsMatch(o.name, oddsEv.home_team)) ph = ml2prob(o.price);
        else pa = ml2prob(o.price);
      }
      if (ph != null && pa != null) {
        const s = ph + (pd || 0) + pa || 1;
        homeP.push(ph / s); drawP.push((pd || 0) / s); awayP.push(pa / s);
      }
    }
    if (totalLine == null) {
      const pt = (bk.markets || []).find((m) => m.key === "totals")?.outcomes?.find((o) => o.point != null)?.point;
      if (pt != null) totalLine = pt;
    }
  }
  if (!homeP.length) return null;
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  let pH = avg(homeP), pD = avg(drawP), pA = avg(awayP);
  if (teamsMatch(oddsEv.away_team, homeName)) { const t = pH; pH = pA; pA = t; } // map to ESPN home/away
  const total = totalLine != null ? Number(totalLine) : 2.7;
  const [lamH, lamA] = ratesForMarket(pH, pA, total);
  const [wH, wD, wA] = outcomeProbs(lamH, lamA, 0, 0);
  return { ph: Math.round(lamH), pa: Math.round(lamA), wH, wD, wA, mkt: marketLine(pH, pD, pA) };
}

// market-based predicted scoreline from ESPN's inline scoreboard odds (already on the row, so
// no extra fetch). The picker's fallback when The Odds API is unavailable (e.g. quota used up).
// home/away here are the ESPN home/away, so no swap is needed.
function espnMarketPrediction(ev) {
  const o = (ev.competitions?.[0]?.odds || [])[0];
  const ml = o?.moneyline;
  if (!ml) return null;
  const px = (s) => { const v = s?.current?.odds ?? s?.close?.odds ?? s?.open?.odds; return v == null ? null : Number(v); };
  const pH0 = ml2prob(px(ml.home)), pD0 = ml2prob(px(ml.draw)), pA0 = ml2prob(px(ml.away));
  if (pH0 == null || pA0 == null) return null;
  const s = pH0 + (pD0 || 0) + pA0 || 1;
  const pH = pH0 / s, pA = pA0 / s;
  const total = Number(o.overUnder) || 2.7;
  const [lamH, lamA] = ratesForMarket(pH, pA, total);
  const [wH, wD, wA] = outcomeProbs(lamH, lamA, 0, 0);
  return { ph: Math.round(lamH), pa: Math.round(lamA), wH, wD, wA, mkt: marketLine(pH, (pD0 || 0) / s, pA) };
}

// today's matches (today + N days) as lightweight rows for a picker
// the widget's fixture pool: recent days (so finished games stay viewable) through the next
// matchweeks. Window sizes are per competition — a club competition plays Tue–Thu every 2–3
// weeks, so it looks weeks ahead where the WC looked days. One ranged ESPN call, de-duped.
// when the window holds nothing still to play, look this far ahead for the next matchday instead
const POOL_REACH_DAYS = 60;
export async function fixturePool({ back = COMP.lookBackDays, ahead = COMP.lookAheadDays } = {}) {
  let board = await scoreboardRange(ymd(-back), ymd(ahead)).catch(() => ({ events: [] }));
  // league-phase matchdays can sit over a month apart (UCL 26/27: MD1 8–10 Sep, MD2 13–14 Oct), which
  // left the slate with no upcoming game and the table with no "next" fixture between them
  const toPlay = (b) => (b.events || []).some((e) => e.competitions?.[0]?.status?.type?.state !== "post");
  if (!toPlay(board) && ahead < POOL_REACH_DAYS) {
    const far = await scoreboardRange(ymd(-back), ymd(POOL_REACH_DAYS)).catch(() => null);
    if (far && toPlay(far)) board = far;
  }
  const seen = new Set(), events = [];
  for (const ev of board.events || []) if (!seen.has(ev.id)) { seen.add(ev.id); events.push(ev); }
  events.sort((a, b) => new Date(a.date) - new Date(b.date));
  return events;
}

export async function listMatchesData(opts = {}) {
  const events = await fixturePool(opts);
  // one cached odds fetch covers every row's predicted scoreline
  let oddsEvents = null;
  if (ODDS_KEY) { try { oddsEvents = await fetchOddsEvents(); } catch { /* no predictions */ } }
  // what's at stake under each group game (tiered competitions only; null everywhere else)
  const stakes = await stakesByEvent();
  return events.map((ev) => {
    const comp = ev.competitions[0];
    const home = comp.competitors.find((t) => t.homeAway === "home");
    const away = comp.competitors.find((t) => t.homeAway === "away");
    const state = comp.status.type.state;
    let pred = null;
    if (oddsEvents) {
      const hn = home.team.displayName, an = away.team.displayName;
      const oe = oddsEvents.find((e) =>
        (teamsMatch(e.home_team, hn) && teamsMatch(e.away_team, an)) ||
        (teamsMatch(e.home_team, an) && teamsMatch(e.away_team, hn)));
      pred = marketPrediction(oe, hn);
    }
    if (!pred) pred = espnMarketPrediction(ev); // fallback: ESPN's inline line (works without the Odds API)
    // freeze the slate's pre-match calls too, so games never opened still get graded. The picker's
    // market prediction lacks totals; the match view's fuller call replaces nothing (first freeze wins)
    if (state === "pre" && pred) freezePrediction(ev, { ...pred, basis: "market (slate)" });
    return {
      id: ev.id, date: ev.date, state,
      home: home.team.displayName, homeAbbr: home.team.abbreviation, homeScore: Number(home.score) || 0,
      away: away.team.displayName, awayAbbr: away.team.abbreviation, awayScore: Number(away.score) || 0,
      homeLogo: home.team.logo || null, awayLogo: away.team.logo || null,
      homeColor: home.team.color ? `#${home.team.color}` : null, awayColor: away.team.color ? `#${away.team.color}` : null,
      homeLeague: clubLeague(home.team.displayName), awayLeague: clubLeague(away.team.displayName),
      live: state === "in", statusText: state === "in" ? (comp.status.displayClock || "LIVE") : state === "post" ? "FT" : null,
      pred,
      ...(stakes ? { stakes: stakes[ev.id] || null } : {}),
    };
  });
}

// the day's $10 parlays for the widget's Parlays view. Generation is expensive (per-game
// model + odds + public-betting fetches), so cache it and rebuild at most every PARLAY_TTL.
// parlays.mjs imports from this module, so import it lazily to avoid a load-time cycle.
let parlayCache = { at: 0, data: null };
const PARLAY_TTL = 30 * 60 * 1000; // 30 min
export async function getDailyParlays(stake = 10) {
  const now = Date.now();
  if (parlayCache.data && now - parlayCache.at < PARLAY_TTL) return parlayCache.data;
  const { generateDailyParlays } = await import("./parlays.mjs");
  const data = await generateDailyParlays(stake);
  parlayCache = { at: now, data };
  return data;
}

// the parlay-builder menu for the widget: upcoming games + their full priced candidate legs, so
// the user can assemble any parlay and see the model's grade. Same per-game cost as the daily
// card, so reuse the same TTL. parlays.mjs imports from this module — lazy import avoids a cycle.
let parlayMenuCache = { at: 0, data: null };
export async function getParlayMenu() {
  const now = Date.now();
  if (parlayMenuCache.data && now - parlayMenuCache.at < PARLAY_TTL) return parlayMenuCache.data;
  const { parlayMenu } = await import("./parlays.mjs");
  const data = await parlayMenu();
  parlayMenuCache = { at: now, data };
  return data;
}

// shape FanDuel's single-book props into the same structure the Odds-API path returns, so the
// renderer draws them unchanged. No other book, so best = null (nothing "beats FanDuel").
function mapFanduelProps(fd) {
  const price = (ml, implied) => ({ primary: fmtAmerican(ml), primaryRaw: ml, best: null, bestBook: null, bestRaw: null, beats: false, implied: implied ?? ml2prob(ml) });
  return {
    scorers: fd.scorers.map((s) => ({ player: s.player, prob: null, twoSided: false, price: price(s.ml, s.implied) })),
    // fairOver stays null for FanDuel's shots-on-target: it posts a one-sided "N or more" ladder,
    // so there is no second side to de-vig against and the view says the vig is still in it
    sot: fd.sot.map((s) => ({ player: s.player, line: s.line, fairOver: s.fairOver ?? null, price: price(s.over, s.implied) })),
    source: "fanduel",
  };
}

// pregame projections are only computed before kickoff; snapshot them (store.mjs: disk or Firestore)
// so we can show them again (to compare against the live/final stats) once the game has started.
// Keyed by event. An unchanged projection isn't re-saved — the page polls every 30 s, and on
// Firestore every save is a billed write.
function loadPregameStore() { return storeGet("pregame", {}); }
function savePregame(id, proj) {
  try {
    const store = loadPregameStore();
    if (store[id] && JSON.stringify(store[id].proj) === JSON.stringify(proj)) return;
    store[id] = { savedAt: Date.now(), proj };
    storeSet("pregame", store);
  } catch { /* best-effort */ }
}
function loadPregame(id) { const e = loadPregameStore()[id]; return e ? e.proj : null; }

// ── predictions: the model's pre-match call for every game it sees, frozen the first time and
// graded once the game is final. This is the model's own scorecard (the bet record is the
// card's). One entry per event: { game, date, homeAbbr, awayAbbr, pred:{ph,pa,wH,wD,wA,pOver25,
// pBTTS,basis}, frozenAt, actual:{h,a}, graded }.
function loadPredStore() { return storeGet("predictions", {}); }
function savePredStore(store) { try { storeSet("predictions", store); } catch { /* best-effort */ } }
// freeze once — the first pre-match look wins, so a later refresh can't quietly revise the call
// ...but only inside FREEZE_HORIZON_H of kickoff. "First sight" used to mean someone opening the
// widget near the game; the website's publisher sees every fixture the moment it enters the pool,
// weeks out, and would lock a call made before lines, form or team news existed.
const FREEZE_HORIZON_H = 48;
const PRED_VERSION = 2;
export function freezePrediction(ev, pred, scorers = null) {
  if (!pred || !ev) return;
  if (Date.parse(ev.date) - Date.now() > FREEZE_HORIZON_H * 3600e3) return;
  const store = loadPredStore();
  const prior = store[ev.id];
  // v: SCORER_SCALE marks which scorer maths produced these %s (fotmob.mjs: 2 = shrunk toward a squad
  // prior). The scorecard never pools the two — v1 claimed 796 scorers and got 450.
  const side = (list) => (list || []).filter((p) => p.scoreProb > 0).slice(0, 6).map((p) => ({ name: p.name, p: p.scoreProb }));
  const packScorers = (pp) => pp ? { v: SCORER_SCALE, home: side(pp.home), away: side(pp.away) } : null;
  if (prior) {
    // the slate's market call has no totals; the fuller match-view call may fill ONLY those in
    // (the 1X2 and scoreline stay as first frozen)
    let filled = false;
    if (prior.pred.pOver25 == null && pred.pOver25 != null) { prior.pred.pOver25 = pred.pOver25; filled = true; }
    if (prior.pred.pBTTS == null && pred.pBTTS != null) { prior.pred.pBTTS = pred.pBTTS; filled = true; }
    // the scorer projections come with the fuller match-view call; freeze them once too
    if (!prior.scorers && scorers && ((scorers.home || []).length || (scorers.away || []).length)) { prior.scorers = packScorers(scorers); filled = true; }
    if (filled) savePredStore(store);
    return;
  }
  const comp = ev.competitions[0];
  const home = comp.competitors.find((t) => t.homeAway === "home"), away = comp.competitors.find((t) => t.homeAway === "away");
  store[ev.id] = {
    game: `${home.team.abbreviation} v ${away.team.abbreviation}`, date: ev.date,
    homeAbbr: home.team.abbreviation, awayAbbr: away.team.abbreviation, homeLogo: home.team.logo || null, awayLogo: away.team.logo || null,
    pred: { ph: pred.ph, pa: pred.pa, wH: pred.wH, wD: pred.wD, wA: pred.wA, pOver25: pred.pOver25 ?? null, pBTTS: pred.pBTTS ?? null, basis: pred.basis || "market" },
    // the market's own line at the moment of this freeze. Written here and ONLY here: a call that was
    // frozen without one never gets one filled in later, because a later line isn't the line the
    // call was made against (and after full time it would be a backfill).
    mkt: pred.mkt || null,
    // which 1X2 maths made the call: 2 = ratesForMarket (December 2026), absent = the 2.2 straight line
    v: PRED_VERSION,
    scorers: packScorers(scorers),
    frozenAt: Date.now(), actual: null, graded: false,
  };
  savePredStore(store);
}
// grade frozen calls against the finished events in the fixture pool; returns every entry with its
// grades plus the running tallies. Cheap (no network) — the pool is passed in.
export async function gradePredictions(events) {
  const store = loadPredStore();
  let changed = false;
  const nrm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z]/g, "");
  const lastTok = (s) => nrm((s || "").split(/\s+/).filter(Boolean).pop());
  for (const ev of events || []) {
    const e = store[ev.id];
    // a graded call is done — unless its scorers are still waiting on FotMob (see below)
    if (!e || (e.graded && !e.scorersPending)) continue;
    const comp = ev.competitions[0];
    if (comp.status.type.state !== "post") continue;
    const home = comp.competitors.find((t) => t.homeAway === "home"), away = comp.competitors.find((t) => t.homeAway === "away");
    e.actual = { h: Number(home.score) || 0, a: Number(away.score) || 0 };
    // scorers: who actually scored, from the finished game's shot map (own goals excluded)
    if (e.scorers) {
      try {
        const xg = await fotmobXG({ name: home.team.displayName, abbr: home.team.abbreviation }, { name: away.team.displayName, abbr: away.team.abbreviation }, ev.date);
        const scored = (xg?.players || []).filter((p) => p.goals > 0);
        // Goals on the board and nobody named means FotMob's shot map isn't there (yet): fotmobXG
        // returns null rather than throwing. This used to fall straight through and mark every
        // listed player "didn't score" for good — 18 of the first 337 graded games. Hold the
        // scorer grades and look again on later passes, for a day and a half; after that they
        // stay blank, and blank is left out of every scorer number.
        if (e.actual.h + e.actual.a > 0 && !scored.length) {
          const waiting = Date.now() - Date.parse(e.date) < 36 * 3600e3;
          if (e.scorersPending !== waiting || !e.graded) { e.scorersPending = waiting; e.graded = true; changed = true; }
          continue;
        }
        delete e.scorersPending;
        const hit = (name, side) => scored.some((q) => q.side === side && (nrm(q.name) === nrm(name) || nrm(q.name).includes(lastTok(name))));
        for (const side of ["home", "away"]) for (const p of e.scorers[side] || []) p.scored = hit(p.name, side);
        e.scorers.actual = { home: scored.filter((q) => q.side === "home").map((q) => q.name), away: scored.filter((q) => q.side === "away").map((q) => q.name) };
      } catch { /* leave the scorer grades for the next pass */ }
    }
    e.graded = true; changed = true;
  }
  // a call whose game has left the fixture pool can never be graded by the loop above. Seven LaLiga
  // calls from mid-September sat ungraded for eleven weeks that way: the publisher ran a few times a
  // day instead of every five minutes, and by the time it looked the games had aged out of the
  // pool's look-back. Ask ESPN for those directly — a few per pass, oldest first, score only (their
  // scorer grades stay blank rather than hit FotMob for a months-old game).
  // Only when the pool is really there, and only for games older than its look-back: an empty pool
  // is ESPN failing, not every game ageing out, and a game graded here is graded for good WITHOUT
  // its scorers — last night's games must wait for the loop above.
  const inPool = new Set((events || []).map((ev) => String(ev.id)));
  const aged = (COMP.lookBackDays + 1) * 86400e3;
  const orphans = !inPool.size ? [] : Object.entries(store)
    .filter(([id, e]) => !e.graded && !inPool.has(String(id)) && Date.now() - Date.parse(e.date) > aged)
    .sort((a, b) => String(a[1].date).localeCompare(String(b[1].date))).slice(0, 6);
  for (const [id, e] of orphans) {
    try {
      const comp = (await summary(id)).header?.competitions?.[0];
      if (!comp?.status?.type?.completed) continue;
      const home = comp.competitors.find((t) => t.homeAway === "home"), away = comp.competitors.find((t) => t.homeAway === "away");
      if (!home || !away) continue;
      e.actual = { h: Number(home.score) || 0, a: Number(away.score) || 0 };
      e.graded = true; changed = true;
    } catch { /* postponed, abandoned or ESPN is down — try again next pass */ }
  }
  if (changed) savePredStore(store);
  const rows = Object.entries(store).map(([id, e]) => {
    const p = e.pred, r = { id, ...e };
    if (e.actual) {
      const { h, a } = e.actual;
      const result = h > a ? "home" : a > h ? "away" : "draw";
      const call = p.wH >= p.wD && p.wH >= p.wA ? "home" : p.wA >= p.wD ? "away" : "draw";
      const pResult = result === "home" ? p.wH : result === "away" ? p.wA : p.wD;
      r.grade = {
        result, call, resultHit: call === result, exact: p.ph === h && p.pa === a, pResult,
        // Brier over the 1X2 (0 perfect, 0.667 for a flat guess)
        brier: [["home", p.wH], ["draw", p.wD], ["away", p.wA]].reduce((s, [k, q]) => s + (q - (k === result ? 1 : 0)) ** 2, 0),
        // the same score for the line this call was frozen against, where one was kept
        mktBrier: e.mkt ? [["home", e.mkt.pH], ["draw", e.mkt.pD], ["away", e.mkt.pA]].reduce((s, [k, q]) => s + (q - (k === result ? 1 : 0)) ** 2, 0) : null,
        over25: h + a > 2.5, over25Call: p.pOver25 != null ? p.pOver25 >= 0.5 : null, over25Hit: p.pOver25 != null ? (p.pOver25 >= 0.5) === (h + a > 2.5) : null,
        btts: h > 0 && a > 0, bttsCall: p.pBTTS != null ? p.pBTTS >= 0.5 : null, bttsHit: p.pBTTS != null ? (p.pBTTS >= 0.5) === (h > 0 && a > 0) : null,
      };
    }
    return r;
  }).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const g = rows.filter((r) => r.grade);
  const rate = (arr, k) => { const v = arr.map((r) => r.grade[k]).filter((x) => x != null); return v.length ? v.filter(Boolean).length / v.length : null; };
  const stats = g.length ? {
    n: g.length, resultRate: rate(g, "resultHit"), exactRate: rate(g, "exact"), over25Rate: rate(g, "over25Hit"), bttsRate: rate(g, "bttsHit"),
    brier: g.reduce((s, r) => s + r.grade.brier, 0) / g.length, logScore: g.reduce((s, r) => s + Math.log(Math.max(r.grade.pResult, 0.01)), 0) / g.length,
  } : { n: 0 };
  // scorer projections: every projected player with a grade, pooled across games
  // ...one scale at a time: the current one as soon as it has a graded game, the old one until then
  const scaleOf = (r) => r.scorers?.v ?? 1;
  // ...and only games whose scorer grades are real: goals with nobody named is a feed that came
  // back empty, not a list of misses (true of 18 games graded before the hold above existed)
  const scorerGraded = (r) => !!r.scorers?.actual && !(r.actual.h + r.actual.a > 0 && !(r.scorers.actual.home || []).length && !(r.scorers.actual.away || []).length);
  const onNew = g.filter((r) => scorerGraded(r) && scaleOf(r) === SCORER_SCALE).reduce((n, r) => n + (r.scorers.home || []).length + (r.scorers.away || []).length, 0);
  const scV = onNew >= 200 || !g.some((r) => scorerGraded(r) && scaleOf(r) !== SCORER_SCALE) ? SCORER_SCALE : 1; // ~17 games' worth
  const gs = g.filter((r) => scorerGraded(r) && scaleOf(r) === scV);
  const sc = gs.flatMap((r) => ["home", "away"].flatMap((side) => (r.scorers[side] || []).filter((p) => p.scored != null)));
  if (sc.length) {
    const tops = gs.flatMap((r) => ["home", "away"].map((side) => (r.scorers[side] || [])[0]).filter((p) => p && p.scored != null));
    const bucket = (lo, hi) => { const b = sc.filter((p) => p.p >= lo && p.p < hi); return b.length ? { n: b.length, projected: b.reduce((s, p) => s + p.p, 0) / b.length, actual: b.filter((p) => p.scored).length / b.length } : null; };
    stats.scorers = {
      v: scV, current: scV === SCORER_SCALE,
      n: sc.length, games: gs.length,
      topRate: tops.length ? tops.filter((p) => p.scored).length / tops.length : null, topN: tops.length,
      expected: sc.reduce((s, p) => s + p.p, 0), actual: sc.filter((p) => p.scored).length,
      brier: sc.reduce((s, p) => s + (p.p - (p.scored ? 1 : 0)) ** 2, 0) / sc.length,
      buckets: [["under 20%", bucket(0, 0.2)], ["20–40%", bucket(0.2, 0.4)], ["40%+", bucket(0.4, 1.01)]].filter(([, b]) => b),
    };
  }
  return { rows, stats };
}

// ── model health: "can I trust this?" answered from the record itself ──────────────────────────
// Everything the Health view draws. No network — it reads the graded calls and the bet log that
// getRecord() already holds. Every figure travels with its n, and where it can with an interval or
// a baseline, because the failure this exists to prevent is a small sample read as a result: the
// first twelve weeks looked like "58% right, Brier 0.545, card +17%" and were really the
// bookmaker's own line, a card that had seen a third of its games and 21 bets.
const HEALTH_MIN_N = 30;      // below this a rate is shown but called too small to read
export function modelHealth(rows, days) {
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  // 95% half-width of a mean, from the spread of its terms
  const half = (a) => { if (a.length < 2) return null; const m = mean(a); return 1.96 * Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1) / a.length); };
  const buckets = (items, edges) => edges.slice(0, -1).map((lo, i) => {
    const hi = edges[i + 1], b = items.filter((x) => x.p >= lo && x.p < hi);
    if (!b.length) return null;
    const said = mean(b.map((x) => x.p)), got = mean(b.map((x) => (x.y ? 1 : 0)));
    // how far "got" can sit from "said" by luck alone at this n (two standard errors)
    return { label: `${Math.round(lo * 100)}–${Math.round(Math.min(hi, 1) * 100)}%`, n: b.length, said, got, slack: 2 * Math.sqrt(said * (1 - said) / b.length) };
  }).filter(Boolean);
  const g = rows.filter((r) => r.grade);

  // 1X2
  const res = { home: 0, draw: 0, away: 0 };
  for (const r of g) res[r.grade.result]++;
  const q = g.length ? [res.home, res.draw, res.away].map((n) => n / g.length) : null;
  const hits = g.map((r) => (r.grade.resultHit ? 1 : 0));
  const withLine = g.filter((r) => r.grade.mktBrier != null);
  const diffs = withLine.map((r) => r.grade.brier - r.grade.mktBrier);
  // a slate call IS the market line pushed through a Poisson, so against that line it can only differ
  // in the draw share; only calls with their own input (form, ratings, xG) can show skill
  const own = withLine.filter((r) => !/^market \(slate\)/.test(r.pred.basis || ""));
  const byBasis = {};
  for (const r of g) { const k = /^market \(slate\)/.test(r.pred.basis || "") ? "the market's line (slate)" : /no market/.test(r.pred.basis || "") ? "ratings, no market" : "market + the model's own inputs"; (byBasis[k] || (byBasis[k] = [])).push(r); }
  const results = {
    n: g.length, pending: rows.length - g.length,
    resultRate: mean(hits), resultHalf: half(hits),
    brier: mean(g.map((r) => r.grade.brier)), brierHalf: half(g.map((r) => r.grade.brier)),
    // what "always quote this sample's home/draw/away rates" would have scored — generous, it is fitted to the answers
    baseBrier: q ? 1 - q.reduce((s, x) => s + x * x, 0) : null,
    outcomes: q ? { home: q[0], draw: q[1], away: q[2] } : null,
    vsMarket: withLine.length ? { n: withLine.length, model: mean(withLine.map((r) => r.grade.brier)), market: mean(withLine.map((r) => r.grade.mktBrier)), diff: mean(diffs), half: half(diffs), ownN: own.length, ownDiff: mean(own.map((r) => r.grade.brier - r.grade.mktBrier)), ownHalf: half(own.map((r) => r.grade.brier - r.grade.mktBrier)) } : null,
    noLine: g.length - withLine.length,
    byBasis: Object.entries(byBasis).map(([basis, a]) => ({ basis, n: a.length, resultRate: mean(a.map((r) => (r.grade.resultHit ? 1 : 0))), brier: mean(a.map((r) => r.grade.brier)) })),
    byVersion: [1, 2].map((v) => { const a = g.filter((r) => (r.v ?? 1) === v); return a.length ? { v, n: a.length, resultRate: mean(a.map((r) => (r.grade.resultHit ? 1 : 0))), brier: mean(a.map((r) => r.grade.brier)) } : null; }).filter(Boolean),
  };
  const calibration = {
    x12: buckets(g.flatMap((r) => [{ p: r.pred.wH, y: r.grade.result === "home" }, { p: r.pred.wD, y: r.grade.result === "draw" }, { p: r.pred.wA, y: r.grade.result === "away" }]), [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 1.01]),
    over25: buckets(g.filter((r) => r.pred.pOver25 != null).map((r) => ({ p: r.pred.pOver25, y: r.grade.over25 })), [0, 0.4, 0.5, 0.6, 0.7, 1.01]),
    btts: buckets(g.filter((r) => r.pred.pBTTS != null).map((r) => ({ p: r.pred.pBTTS, y: r.grade.btts })), [0, 0.4, 0.5, 0.6, 0.7, 1.01]),
  };

  // scorers, one block per scale — never pooled
  const scorers = [1, 2].map((v) => {
    const real1 = (r) => !!r.scorers?.actual && !(r.actual.h + r.actual.a > 0 && !(r.scorers.actual.home || []).length && !(r.scorers.actual.away || []).length); // gradePredictions' scorerGraded
    const gs = g.filter((r) => real1(r) && (r.scorers.v ?? 1) === v);
    const pts = gs.flatMap((r) => ["home", "away"].flatMap((side) => (r.scorers[side] || []).filter((p) => p.scored != null).map((p) => ({ p: p.p, y: !!p.scored }))));
    if (!pts.length) return null;
    const rate = mean(pts.map((x) => (x.y ? 1 : 0)));
    // every real scorer in those games, to count how many the six-a-side lists never named
    const real = gs.reduce((s, r) => s + (r.scorers.actual ? (r.scorers.actual.home || []).length + (r.scorers.actual.away || []).length : 0), 0);
    return {
      v, current: v === SCORER_SCALE, n: pts.length, games: gs.length,
      expected: pts.reduce((s, x) => s + x.p, 0), actual: pts.filter((x) => x.y).length, realScorers: real,
      brier: mean(pts.map((x) => (x.p - (x.y ? 1 : 0)) ** 2)),
      // "give every listed player the same %": if the model can't beat this its ranking adds nothing
      baseBrier: rate * (1 - rate),
      buckets: buckets(pts, [0, 0.1, 0.2, 0.3, 0.4, 0.5, 1.01]),
    };
  }).filter(Boolean);

  // the paper card (real-money tickets are the owner's picks, not the model's)
  const paper = days.flatMap((d) => (d.parlays || []).filter((p) => !p.real).map((p) => ({ ...p, date: d.date })));
  const settled = paper.filter((p) => p.settled);
  let staked = 0, returned = 0, wins = 0;
  for (const p of settled) { staked += p.stake; if (p.result === "win") { returned += p.payout; wins++; } else if (p.result === "push") returned += p.stake; }
  const legs = paper.flatMap((p) => (p.legs || []).map((l) => ({ p, l })));
  const CLOSEABLE = new Set(["Moneyline", "Total", "BTTS", "DNB", "TeamTotal", "Spread"]);
  const closeable = legs.filter(({ l }) => CLOSEABLE.has(l.market) && l.id != null);
  const closed = closeable.filter(({ l }) => l.closeMl != null);
  const good = closed.filter(({ p, l }) => p.pricedAt != null && l.closeAt != null && Date.parse(l.closeAt) - p.pricedAt >= 15 * 60e3 && l.ml != null);
  const clvPts = good.map(({ l }) => ml2prob(l.closeMl) - ml2prob(l.ml));
  const counted = days.filter((d) => d.slate);
  const gameDays = counted.filter((d) => d.slate.scheduled > 0);
  const edges = legs.map(({ l }) => l.edge).filter((e) => e != null);
  const card = {
    days: days.length, emptyDays: days.filter((d) => !(d.parlays || []).some((p) => !p.real)).length,
    bets: paper.length, settled: settled.length, wins, staked, profit: returned - staked, roi: staked ? (returned - staked) / staked : null,
    // 95% range on the win rate (Wilson) — the honest width of "13 of 21"
    winRange: settled.length ? (() => { const n = settled.length, p = wins / n, z = 1.96, d = 1 + z * z / n, c = p + z * z / (2 * n), w = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - w) / d, (c + w) / d]; })() : null,
    legs: legs.length, lowScoring: legs.filter(({ l }) => /\bUnder\b/i.test(l.pick || "") || (l.market === "BTTS" && /no/i.test(l.pick || ""))).length,
    avgEdge: mean(edges), maxEdge: edges.length ? Math.max(...edges) : null,
    closes: { wanted: closeable.length, captured: closed.length, counted: good.length, discarded: closed.length - good.length, avgPts: mean(clvPts), half: half(clvPts), beat: clvPts.filter((c) => c > 0).length },
    // since the log started recording when the card was built and how many games it priced
    // a matchday is BLIND when it had games and none were still to kick off when the card was built
    seen: counted.length ? {
      since: counted[0].date, days: counted.length, gameDays: gameDays.length, blindDays: gameDays.filter((d) => !d.slate.upcoming).length,
      scheduled: gameDays.reduce((s, d) => s + d.slate.scheduled, 0), upcoming: gameDays.reduce((s, d) => s + d.slate.upcoming, 0), priced: gameDays.reduce((s, d) => s + d.slate.priced, 0),
    } : null,
  };

  // the verdicts, in plain words. Each says what it rests on; none of them rounds up.
  const pct = (x) => `${Math.round(x * 100)}%`;
  const verdicts = [];
  const say = (area, level, text) => verdicts.push({ area, level, text }); // level: ok | warn | bad | wait
  if (!results.n) say("Match results", "wait", "No graded calls yet.");
  else {
    const slateN = (byBasis["the market's line (slate)"] || []).length;
    say("Match results", slateN / results.n > 0.8 ? "warn" : "ok",
      `${pct(results.resultRate)} right over ${results.n} games (±${Math.round((results.resultHalf || 0) * 100)} points), Brier ${results.brier.toFixed(3)}. ${slateN} of ${results.n} calls are the bookmaker's own line re-expressed, so this is how good the market is, not how good the model is.`);
    const vm = results.vsMarket;
    if (!vm) say("Model v market", "wait", `Unmeasured: none of the ${results.n} graded calls kept the line it was made against. New calls do, from December 2026.`);
    else if (vm.ownN < HEALTH_MIN_N) say("Model v market", "wait", `${vm.n} graded calls kept their line; only ${vm.ownN} of them had inputs of the model's own, and that is too few to read (${HEALTH_MIN_N} needed). Slate calls match the market by construction.`);
    else say("Model v market", vm.ownDiff + (vm.ownHalf || 0) < 0 ? "ok" : vm.ownDiff - (vm.ownHalf || 0) > 0 ? "bad" : "warn",
      `On ${vm.ownN} calls with the model's own inputs its Brier is ${vm.ownDiff < 0 ? "better" : "worse"} than the line's by ${Math.abs(vm.ownDiff).toFixed(3)} (±${(vm.ownHalf || 0).toFixed(3)})${Math.abs(vm.ownDiff) <= (vm.ownHalf || 0) ? " — inside the noise" : ""}.`);
  }
  for (const s of scorers) {
    const off = s.actual / s.expected;
    const level = s.n < 200 ? "wait" : Math.abs(off - 1) > 0.25 ? "bad" : s.brier >= s.baseBrier ? "warn" : "ok";
    say(s.current ? "Scorers" : "Scorers (old scale)", level,
      `${s.current ? "" : "Before the December 2026 fix: "}${s.expected.toFixed(0)} scorers projected, ${s.actual} scored (${s.n} players, ${s.games} games). ${Math.abs(off - 1) > 0.25 ? "The %s are not honest" : "The scale is honest"}${s.n < 200 ? ", on a small sample" : ""}; Brier ${s.brier.toFixed(3)} v ${s.baseBrier.toFixed(3)} for giving every listed player the same % — ${s.brier < s.baseBrier - 0.003 ? "the ranking adds a little" : "the ranking adds almost nothing"}. Display-only.`);
  }
  if (!scorers.some((s) => s.current)) say("Scorers", "wait", "No game graded on the new scale yet.");
  if (!card.settled) say("The card", "wait", "No settled paper bets yet.");
  else say("The card", card.settled < 100 ? "wait" : card.roi > 0 ? "ok" : "bad",
    `${card.wins} of ${card.settled} paper bets won (${card.profit >= 0 ? "+" : "−"}$${Math.abs(card.profit).toFixed(2)} on $${card.staked.toFixed(0)}). The win rate could honestly be anywhere from ${pct(card.winRange[0])} to ${pct(card.winRange[1])}${card.settled < 100 ? " — far too few to call it profitable or not" : ""}.`);
  if (card.legs >= 8 && card.lowScoring / card.legs > 0.7) say("Card lean", "warn",
    `${card.lowScoring} of ${card.legs} picks are Unders or BTTS No, on claimed edges averaging ${(100 * (card.avgEdge || 0)).toFixed(1)} points. Check the totals calibration below: where the model's goal %s miss by more than that edge, the lean is its own error, not the market's.`);
  const cl = card.closes;
  if (cl.wanted) say("Closing line", cl.counted >= HEALTH_MIN_N ? (cl.avgPts > 0 ? "ok" : "bad") : "wait",
    cl.counted ? `${cl.counted} of ${cl.wanted} legs have a real close: ${cl.avgPts >= 0 ? "+" : "−"}${Math.abs(cl.avgPts * 100).toFixed(1)} points on average, ${cl.beat} beat it${cl.counted < HEALTH_MIN_N ? ` — too few to read (${HEALTH_MIN_N} needed)` : ""}.`
      : `Unmeasured: 0 of ${cl.wanted} legs have a usable close${cl.discarded ? ` (${cl.discarded} were stored, but written by the same run that priced the bet, so they compare a price with itself)` : ""}.`);
  if (card.seen?.gameDays) say("Card coverage", card.seen.gameDays < 10 ? "wait" : card.seen.upcoming / card.seen.scheduled < 0.7 ? "warn" : "ok", `Since ${card.seen.since}: ${card.seen.upcoming} of ${card.seen.scheduled} games were still to kick off when the card was built, and ${card.seen.priced} could be priced. ${card.seen.blindDays} of ${card.seen.gameDays} matchdays were built too late to see any game.`);
  else say("Card coverage", "wait", "Not counted before December 2026 — until then a day with no bets could not be told apart from a card built after every game had kicked off.");
  return { asOf: Date.now(), minN: HEALTH_MIN_N, results, calibration, scorers, card, verdicts };
}

// grade saved pregame projections against the actual final box score (corners total + total
// shots), persisting actuals so finished games aren't refetched. Returns accuracy aggregates:
// { corners: { n, mae, projAvg, actualAvg }, shots: {...} } — answers "are these any good?"
export async function getProjectionAccuracy() {
  const store = loadPregameStore();
  const num = (v) => parseInt(v || 0, 10) || 0;
  let changed = false;
  for (const id of Object.keys(store)) {
    const e = store[id];
    if (e.graded || !e.proj) continue;
    try {
      const sum = await summary(id);
      if (!sum.header?.competitions?.[0]?.status?.type?.completed) continue;
      const teams = sum.boxscore?.teams || [];
      const hm = statMap(teams[0] || {}), am = statMap(teams[1] || {});
      const corners = num(hm.wonCorners) + num(am.wonCorners);
      const shots = num(hm.totalShots) + num(am.totalShots);
      e.actual = { cornersTotal: corners || null, shotsTotal: shots || null };
      e.graded = true; changed = true;
    } catch { /* not final / fetch failed */ }
  }
  if (changed) { try { storeSet("pregame", store); } catch { /* ignore */ } }
  const cP = [], cA = [], sP = [], sA = [];
  for (const id of Object.keys(store)) {
    const e = store[id];
    if (!e.graded || !e.actual || !e.proj) continue;
    if (e.actual.cornersTotal != null && e.proj.corners?.total != null) { cP.push(e.proj.corners.total); cA.push(e.actual.cornersTotal); }
    const sProj = (e.proj.shots?.home?.shots || 0) + (e.proj.shots?.away?.shots || 0);
    if (e.actual.shotsTotal != null && sProj) { sP.push(sProj); sA.push(e.actual.shotsTotal); }
  }
  const agg = (P, A) => P.length ? {
    n: P.length,
    mae: P.reduce((s, p, i) => s + Math.abs(p - A[i]), 0) / P.length,
    projAvg: P.reduce((s, p) => s + p, 0) / P.length,
    actualAvg: A.reduce((s, a) => s + a, 0) / A.length,
  } : null;
  return { corners: agg(cP, cA), shots: agg(sP, sA) };
}

// the bet record for the widget: settles finished games, then returns calibration/performance
// stats plus the logged parlay history (newest day first). Cached briefly (settle hits network).
// betlog.mjs imports from this module, so import it lazily to avoid a load-time cycle.
let recordCache = { at: 0, data: null };
const RECORD_TTL = 5 * 60 * 1000; // 5 min
export async function getRecord() {
  const now = Date.now();
  if (recordCache.data && now - recordCache.at < RECORD_TTL) return recordCache.data;
  try {
    const bl = await import("./betlog.mjs");
    await bl.settle().catch(() => {});
    const log = bl.readLog();
    const projAccuracy = await getProjectionAccuracy().catch(() => null);
    const predictions = await gradePredictions(await fixturePool().catch(() => []));
    const data = { stats: bl.stats(), recent: bl.statsRecent(7), projAccuracy, goalsBias: bl.goalsBias(), predictions, health: modelHealth(predictions.rows, log.days || []), days: (log.days || []).slice().reverse() }; // newest first
    recordCache = { at: now, data };
    return data;
  } catch (e) {
    return { error: String(e?.message || e), stats: null, days: [] };
  }
}

// persist a user-built parlay from the widget's Parlay Builder, then invalidate the record cache so
// the next getRecord() re-reads the log (and settles it as games finish). betlog imports from this
// module, so import it lazily to avoid a load-time cycle.
export async function trackParlay(payload) {
  const bl = await import("./betlog.mjs");
  const res = bl.trackParlay(payload);
  if (res?.ok) recordCache = { at: 0, data: null };
  return res;
}

// snapshot closing FanDuel prices for pending legs near kickoff (CLV read). Called from the
// widget's poll loop; betlog throttles itself internally. Lazy import — betlog imports from
// this module, so a static import would create a load-time cycle.
export async function captureClosing() {
  try {
    const bl = await import("./betlog.mjs");
    return await bl.captureClosing();
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

// knockout rounds in bracket order (ESPN season.slug) — per competition
const KO_ORDER = COMP.koOrder;
const KO_LABEL = COMP.koLabel;

// two-legged ties: fold both legs of a pairing into ONE bracket entry — aggregate score, winner
// from the decisive leg — so the bracket shows ties, not games. Oriented as the 1st leg's
// home/away. Single-leg games in the round (the final) pass through untouched.
function foldLegs(games) {
  games.sort((x, y) => new Date(x.date) - new Date(y.date));
  const ties = [], byPair = new Map();
  for (const g of games) {
    if (!g.leg) { ties.push(g); continue; }
    const key = [g.homeAbbr, g.awayAbbr].sort().join("|");
    let t = byPair.get(key);
    if (!t) { t = { legs: [] }; byPair.set(key, t); ties.push(t); }
    t.legs.push(g);
  }
  for (const t of ties) {
    if (!t.legs) continue;
    const [l1, l2] = t.legs;
    // leg-2 sides are swapped relative to leg 1, so leg-2 away goals belong to the leg-1 home side
    const hAgg = l1.homeScore + (l2 ? l2.awayScore : 0), aAgg = l1.awayScore + (l2 ? l2.homeScore : 0);
    const done = !!l2 && l2.state === "post", live = t.legs.some((l) => l.state === "in");
    const played = t.legs.some((l) => l.state === "post");
    let homeWin = false, awayWin = false;
    if (done) {
      if (hAgg > aAgg) homeWin = true; else if (aAgg > hAgg) awayWin = true;
      else { homeWin = l2.awayWin; awayWin = l2.homeWin; } // level on aggregate: ET/pens in leg 2
    }
    // click target: the live leg, else the most recent leg that has started, else the 1st leg
    const focus = t.legs.find((l) => l.state === "in") || [...t.legs].reverse().find((l) => l.state !== "pre") || l1;
    Object.assign(t, {
      id: focus.id, date: l1.date, leg: null,
      homeAbbr: l1.homeAbbr, awayAbbr: l1.awayAbbr, homeLogo: l1.homeLogo, awayLogo: l1.awayLogo,
      homeScore: hAgg, awayScore: aAgg, played,
      homeShoot: done && l2.awayShoot != null ? l2.awayShoot : null,
      awayShoot: done && l2.homeShoot != null ? l2.homeShoot : null,
      homeWin, awayWin,
      state: done ? "post" : live ? "in" : "pre",
      statusText: live ? (t.legs.find((l) => l.state === "in").statusText || "LIVE") : done ? "FT" : null,
      legScores: t.legs.map((l) => (l.state === "pre" ? null : `${l.homeScore}–${l.awayScore}`)),
      nextLeg: !done && l2 && l1.state === "post" ? l2.date : null,
      pred: !played ? l1.pred : null,
    });
  }
  return ties;
}

// scan fixtures for knockout games (season.slug not a phase slug), grouped by round. The whole
// knockout window is scanned in one ranged call — a rolling window anchored on today drops the
// early rounds off the bracket as the tournament progresses.
async function scanKnockout() {
  if (!COMP.knockoutWindow) return []; // a domestic league has no bracket
  const [from, to] = COMP.knockoutWindow;
  const board = await scoreboardRange(from, to).catch(() => ({ events: [] }));
  const seen = new Set(), byRound = new Map();
  for (const ev of board.events || []) {
    const slug = ev.season?.slug || "";
    // koSide: knockout games that aren't a bracket round (the Nations League's promotion/relegation
    // play-offs are ties between tiers — drawn as the bracket's first column they'd look like R16)
    if (isPhaseSlug(slug) || (COMP.koSide || []).includes(slug) || seen.has(ev.id)) continue;
    seen.add(ev.id);
    const c = ev.competitions[0];
    const home = c.competitors.find((t) => t.homeAway === "home"), away = c.competitors.find((t) => t.homeAway === "away");
    const st = c.status.type.state;
    (byRound.get(slug) || byRound.set(slug, []).get(slug)).push({
      id: ev.id, date: ev.date, leg: c.leg?.value ? Number(c.leg.value) : null,
      homeAbbr: home.team.abbreviation, awayAbbr: away.team.abbreviation, homeLogo: home.team.logo, awayLogo: away.team.logo,
      homeScore: Number(home.score) || 0, awayScore: Number(away.score) || 0,
      // shootout scores + explicit winner flags. With pens the 90' scores stay level, so the
      // bracket can't infer the winner from score — ESPN sets competitor.winner on finished games.
      homeShoot: home.shootoutScore != null ? Number(home.shootoutScore) : null,
      awayShoot: away.shootoutScore != null ? Number(away.shootoutScore) : null,
      homeWin: home.winner === true, awayWin: away.winner === true,
      state: st, statusText: st === "in" ? (c.status.displayClock || "LIVE") : st === "post" ? "FT" : null,
      // "model favors X%" chip on unplayed ties — ESPN's inline line, zero extra fetch cost
      pred: st === "pre" ? espnMarketPrediction(ev) : null,
    });
  }
  return [...byRound.entries()]
    .sort((a, b) => KO_ORDER.indexOf(a[0]) - KO_ORDER.indexOf(b[0]))
    .map(([slug, games]) => ({
      slug, label: KO_LABEL[slug] || slug,
      games: COMP.twoLegged ? foldLegs(games) : games.sort((x, y) => new Date(x.date) - new Date(y.date)),
    }));
}

// group standings (all 12 groups) + a knockout bracket once the group stage finishes. Cached.
let standingsCache = { at: 0, data: null };
const STANDINGS_TTL = 10 * 60 * 1000;
export async function getStandings() {
  const now = Date.now();
  if (standingsCache.data && now - standingsCache.at < STANDINGS_TTL) return standingsCache.data;
  try {
    const j = await getJSON(STANDINGS_URL);
    const num = (st, k) => (st[k] ? (st[k].value ?? parseFloat(st[k].displayValue)) : null);
    const groups = (j.children || []).map((g) => {
      const entries = (g.standings?.entries || []).map((e) => {
        const st = Object.fromEntries((e.stats || []).map((s) => [s.name, s]));
        return {
          abbr: e.team?.abbreviation || "", name: e.team?.displayName || "", logo: e.team?.logos?.[0]?.href || null, league: clubLeague(e.team?.displayName),
          rank: num(st, "rank"), played: num(st, "gamesPlayed") || 0,
          w: num(st, "wins") || 0, d: num(st, "ties") || 0, l: num(st, "losses") || 0,
          gd: st.pointDifferential?.displayValue ?? String(num(st, "pointDifferential") ?? "0"),
          pts: num(st, "points") || 0, advanced: num(st, "advanced") === 1,
        };
      }).sort((a, b) => (a.rank || 99) - (b.rank || 99));
      // qualification zone by rank (e.g. UCL: 1–8 straight through, 9–24 play-off) for row colouring.
      // A tiered competition (the Nations League) has its own zones, games and words per tier.
      const name = g.name || g.abbreviation || "Group";
      const rules = groupRules(name);
      for (const e of entries) e.zone = (rules.zones.find((z) => e.rank != null && e.rank <= z.upTo) || {}).cls || null;
      return { name, entries, games: rules.games, tier: rules.tier, zoneLabels: rules.zoneLabels, cuts: rules.cuts };
    });
    const groupStageDone = COMP.koOrder.length > 0 && groups.length > 0 && groups.every((g) => g.entries.length && g.entries.every((e) => e.played >= g.games));
    const knockout = await scanKnockout().catch(() => []);
    const data = { groups, groupStageDone, knockout, comp: compMeta() };
    standingsCache = { at: now, data };
    return data;
  } catch (e) {
    return { error: String(e?.message || e), groups: [], knockout: [] };
  }
}

// ── what's at stake (tiered groups: the Nations League) ─────────────────────────────────────────
// For a group game still to play: what each side's result would settle, as a pure function of the
// group's points and the group games left. Every W/D/L combination of the other remaining games is
// enumerated (3^n), and for each side and each result of THIS game we collect the final places
// still reachable on points, then name them through the tier's zones (competition.mjs `stakes`).
// Level points count as either order — UEFA's head-to-head tie-breakers aren't modelled — so
// "secures" and "confirms" are only said when no tie could undo them, and "in reach" means
// reachable on points, nothing stronger. With more than STAKES_MAX_OTHERS other games left nothing
// is ever settled yet, so the enumeration isn't run at all (and it keeps the cost at 3^9 per game).
const STAKES_MAX_OTHERS = 8;
export function matchStakes({ entries, remaining, home, away, rules, group = null }) {
  if (!rules?.stakes || !rules.zones?.length || !entries?.length) return null;
  if (remaining.length > STAKES_MAX_OTHERS) return null;
  const idx = (name) => entries.findIndex((e) => teamMatch(e.name, name));
  const hi = idx(home), ai = idx(away);
  if (hi < 0 || ai < 0 || hi === ai) return null;
  const others = remaining.map(([h, a]) => [idx(h), idx(a)]);
  if (others.some(([h, a]) => h < 0 || a < 0)) return null;
  // the table and the fixture list must agree: games played + games left = games per team, or the
  // standings are mid-update (a game just ended) and nothing can be claimed from them
  const left = entries.map(() => 0);
  for (const [h, a] of [[hi, ai], ...others]) { left[h]++; left[a]++; }
  if (entries.some((e, i) => (Number(e.played) || 0) + left[i] !== rules.games)) return null;

  const zoneOf = (pos) => { const z = rules.zones.findIndex((x) => pos <= x.upTo); return z < 0 ? rules.zones.length : z; };
  const nameOf = (z) => (z < rules.zones.length ? rules.stakes[rules.zones[z].cls] : rules.stakes.out) || null;
  // reach[side][result] = Set of zones; result 0 = home win, 1 = draw, 2 = away win
  const reach = [[new Set(), new Set(), new Set()], [new Set(), new Set(), new Set()]];
  const pts = entries.map((e) => Number(e.pts) || 0);
  const settle = (r) => {
    for (const [k, t] of [[0, hi], [1, ai]]) {
      const p = pts[t];
      let best = 1, worst = 0;
      for (const q of pts) { if (q > p) best++; if (q >= p) worst++; }
      for (let pos = best; pos <= worst; pos++) reach[k][r].add(zoneOf(pos));
    }
  };
  const walk = (i, r) => {
    if (i === others.length) return settle(r);
    const [h, a] = others[i];
    pts[h] += 3; walk(i + 1, r); pts[h] -= 3;
    pts[h] += 1; pts[a] += 1; walk(i + 1, r); pts[h] -= 1; pts[a] -= 1;
    pts[a] += 3; walk(i + 1, r); pts[a] -= 3;
  };
  pts[hi] += 3; walk(0, 0); pts[hi] -= 3;
  pts[hi] += 1; pts[ai] += 1; walk(0, 1); pts[hi] -= 1; pts[ai] -= 1;
  pts[ai] += 3; walk(0, 2); pts[ai] -= 3;

  // one clause per side, the sharpest true one. A win is never worse for a side than a draw or a
  // loss, so its best reachable zone always sits in the win set and its worst in the loss set.
  const clause = (k) => {
    const [W, D, L] = k === 0 ? reach[0] : [reach[1][2], reach[1][1], reach[1][0]];
    const all = new Set([...W, ...D, ...L]);
    const best = Math.min(...all), worst = Math.max(...all);
    if (!nameOf(best) || !nameOf(worst)) return null;
    if (all.size === 1) return { kind: "done", zone: best, text: `already certain of ${nameOf(best)}` };
    if (D.size === 1 && D.has(best)) return { kind: "draw", zone: best, text: `a draw is enough for ${nameOf(best)}` };
    if (W.size === 1) return { kind: "win", zone: best, text: `a win secures ${nameOf(best)}` };
    if (L.size === 1) return { kind: "loss", zone: worst, text: `a loss confirms ${nameOf(worst)}` };
    if (!D.has(best) && !L.has(best)) return { kind: "must", zone: best, text: `must win to keep ${nameOf(best)} in reach` };
    if (!L.has(best)) return { kind: "avoid", zone: best, text: `a loss ends the hope of ${nameOf(best)}` };
    if (!W.has(worst)) return { kind: "escape", zone: worst, text: `a win rules out ${nameOf(worst)}` };
    return null;
  };
  const [ch, ca] = [clause(0), clause(1)];
  const both = ch && ca && ch.kind === "done" && ca.kind === "done" && ch.zone === ca.zone;
  const line = both ? `both already certain of ${nameOf(ch.zone)}`
    : [ch && `${home}: ${ch.text}`, ca && `${away}: ${ca.text}`].filter(Boolean).join(" · ") || null;
  return { line, home: ch?.text || null, away: ca?.text || null, left: remaining.length + 1, group };
}

// every unplayed group game's stakes, by ESPN event id — only for competitions whose tiers name
// their zones (so the Premier League, LaLiga and the Champions League never fetch anything here).
// One ranged ESPN call over the league phase plus the cached standings; cached like the standings.
let stakesCache = { at: 0, data: null };
export async function stakesByEvent() {
  if (!COMP.leagues || !COMP.phaseDates) return null;
  const now = Date.now();
  if (stakesCache.data && now - stakesCache.at < STANDINGS_TTL) return stakesCache.data;
  try {
    const [std, board] = await Promise.all([getStandings(), scoreboardRange(...COMP.phaseDates)]);
    if (!std?.groups?.length) return null;
    const games = (board.events || []).filter((ev) => isPhaseSlug(ev.season?.slug)).map((ev) => {
      const c = ev.competitions[0];
      const side = (ha) => c.competitors.find((t) => t.homeAway === ha)?.team?.displayName || "";
      return { id: ev.id, state: c.status?.type?.state, home: side("home"), away: side("away") };
    });
    const out = {};
    for (const g of std.groups) {
      const rules = groupRules(g.name);
      if (!rules.stakes) continue;
      const member = (n) => g.entries.some((e) => teamMatch(e.name, n));
      const left = games.filter((x) => x.state !== "post" && member(x.home) && member(x.away));
      for (const x of left) {
        const st = matchStakes({ entries: g.entries, remaining: left.filter((y) => y !== x).map((y) => [y.home, y.away]), home: x.home, away: x.away, rules, group: g.name });
        if (st) out[x.id] = st;
      }
    }
    stakesCache = { at: now, data: out };
    return out;
  } catch { return null; }
}
// the tier a national team's group sits in ("C" for Group C2), or null — the card's C/D guard
export async function tierOf(teamName) {
  if (!COMP.leagues) return null;
  const std = await getStandings().catch(() => null);
  const g = (std?.groups || []).find((x) => x.entries.some((e) => teamMatch(e.name, teamName)));
  return g ? groupRules(g.name).tier : null;
}

// ── national-team rating prior (MODEL.md §1, "national teams") ─────────────────────────────────
// A national team plays 4–6 competitive games a year and League C/D games are barely priced, so the
// club recipe (rebuild the market line, tilt it by three games of xG) has little to work with. This
// prior is World Football Elo (eloratings.mjs) turned into goal rates, nudged by recent results
// against what Elo expected. Not fitted: the constants are stated, and the frozen predictions grade
// it like everything else. Match-page path only — the daily card never sees it.
const RATING_HOME_ADV = 100;   // eloratings.net's own home bonus, in rating points
const RATING_TOTAL = 2.6;      // goals in an unpriced international (used only when ESPN has no total)
const RATING_WEAK_FLOOR = 0.3; // the weaker side's goal rate never drops below this
const RATING_MAX_SUP = 4.5;    // goals; reached near 800 points apart (Spain v Gibraltar is ~1270) — no rout is priced past it
const RATING_WEIGHT = 0.25;    // the prior's share when a market line exists
const FORM_GAMES = 6, FORM_SHRINK = 4, FORM_CAP = 0.5;
// goal rates for a signed supremacy: the total holds until the weaker side hits the floor, after
// which the stronger side's rate carries the rest — a mismatch scores more, not the same 2.6 split
const splitSup = (sup, total) => {
  const s = Math.min(RATING_MAX_SUP, Math.abs(sup)), weak = Math.max(RATING_WEAK_FLOOR, (total - s) / 2);
  return sup >= 0 ? [weak + s, weak] : [weak, weak + s];
};
// the goal supremacy whose Poisson expected score (win + half a draw) equals Elo's expected result
// 1 / (1 + 10^(−dr/400)); signed like dr. Bisection — the expected score rises with supremacy.
export function eloSupremacy(dr, total = RATING_TOTAL) {
  const we = 1 / (1 + 10 ** (-Math.abs(dr) / 400));
  let lo = 0, hi = RATING_MAX_SUP;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2, [s, w] = splitSup(mid, total), [pS, pD] = outcomeProbs(s, w, 0, 0);
    if (pS + pD / 2 < we) lo = mid; else hi = mid;
  }
  return dr >= 0 ? lo : -lo;
}
// recent results against what Elo expected, in goals a game: each finished game's goal difference
// minus the Elo-implied supremacy (opponent's rating, home bonus to whoever FotMob lists at home),
// friendlies at half weight (rotated squads), each residual capped at ±3 so one rout can't dominate,
// shrunk toward 0 by FORM_SHRINK phantom games and capped at ±FORM_CAP. Elo has already moved on
// these same results, which is why the nudge is kept this small.
async function nationForm(ref, myElo) {
  const games = await recentMatches(ref, FORM_GAMES).catch(() => []);
  let num = 0, den = 0, n = 0;
  for (const f of games) {
    if (f.home.score == null || f.away.score == null) continue;
    const atHome = teamMatch(f.home.name, ref.name);
    const opp = await eloRating(atHome ? f.away.name : f.home.name);
    if (!opp) continue;
    const dr = myElo - opp.rating + (atHome ? RATING_HOME_ADV : -RATING_HOME_ADV);
    const gd = atHome ? f.home.score - f.away.score : f.away.score - f.home.score;
    const res = Math.max(-3, Math.min(3, gd - eloSupremacy(dr)));
    const w = f.friendly ? 0.5 : 1;
    num += w * res; den += w; n++;
  }
  return { adj: Math.max(-FORM_CAP, Math.min(FORM_CAP, num / (den + FORM_SHRINK))), games: n };
}
// the prior for one game → { lamH, lamA, wH, wD, wA, home/away: { elo, rank, form, games }, … } or
// null (not a national-team competition, or either side unrated — the caller keeps the market path)
export async function nationPrior(homeRef, awayRef, { neutral = false, total = null } = {}) {
  if (!COMP.nations) return null;
  try {
    const [h, a] = await Promise.all([eloRating(homeRef.name), eloRating(awayRef.name)]);
    if (!h || !a) return null;
    const [fh, fa] = await Promise.all([nationForm(homeRef, h.rating), nationForm(awayRef, a.rating)]);
    const T = Number(total) > 0 ? Number(total) : RATING_TOTAL;
    const dr = h.rating - a.rating + (neutral ? 0 : RATING_HOME_ADV);
    const eloSup = eloSupremacy(dr, T);
    // each side's form is a full goal-difference residual that also carries its opponents' own
    // mis-rating, so half of the difference is used
    const sup = eloSup + (fh.adj - fa.adj) / 2;
    const [lamH, lamA] = splitSup(sup, T);
    const [wH, wD, wA] = outcomeProbs(lamH, lamA, 0, 0);
    return {
      source: "eloratings.net", dr, eloSup, sup, total: T, lamH, lamA, wH, wD, wA,
      home: { elo: h.rating, rank: h.rank, form: fh.adj, games: fh.games },
      away: { elo: a.rating, rank: a.rank, form: fa.adj, games: fa.games },
    };
  } catch { return null; }
}

// high-level state for the widget: a single match view (by query, or the lone live game),
// plus the day's match list for the picker. Never throws — returns { error } instead.
export async function getWidgetState(query) {
  try {
    // pull previous days + today + the next 2 (merged, de-duped) so BOTH past (finished) and
    // future games from the picker resolve — not just today's. Previously this used today-only
    // scoreboard(), so clicking a past or future game found nothing and showed a blank view.
    const events = await fixturePool();
    let ev = null;
    // a stale saved query (a match from a past window/competition) must not blank the widget —
    // fall through to the auto pick when it matches nothing
    if (query) ev = findEvent(events, query);
    if (!ev) {
      // auto: prefer a live game; otherwise fall back to the soonest upcoming one so the
      // widget always shows something useful
      const live = events.filter((e) => e.competitions[0].status.type.state === "in");
      if (live.length) ev = live[0];
      else {
        const upcoming = events
          .filter((e) => e.competitions[0].status.type.state === "pre")
          .sort((a, b) => new Date(a.date) - new Date(b.date));
        ev = upcoming[0] || events[0] || null;
      }
    }
    const matches = await listMatchesData().catch(() => []);
    if (!ev) return { match: null, matches, comp: compMeta() };

    const sum = await summary(ev.id);
    let liveOdds = null;
    if (ODDS_KEY) {
      try {
        const comp = ev.competitions[0];
        const h = comp.competitors.find((t) => t.homeAway === "home");
        const a = comp.competitors.find((t) => t.homeAway === "away");
        liveOdds = matchOdds(await fetchOddsEvents(oddsTtlFor(comp.status?.type?.state)), h.team.displayName, a.team.displayName);
      } catch { /* fall back to ESPN pre-match */ }
    }
    const comp0 = ev.competitions[0];
    const h0 = comp0.competitors.find((t) => t.homeAway === "home");
    const a0 = comp0.competitors.find((t) => t.homeAway === "away");
    const homeRef = { name: h0.team.displayName, abbr: h0.team.abbreviation };
    const awayRef = { name: a0.team.displayName, abbr: a0.team.abbreviation };
    // real xG once live; Action Network splits + FanDuel odds always; pregame projections
    // (corners/saves/xG priors from Round 1 form) only before kickoff — all best-effort, parallel
    const isPre = comp0.status.type.state === "pre";
    // national teams also get the Elo + form prior pre-match (null for clubs, or if either side is unrated)
    const espnTotal = Number((sum.pickcenter || sum.odds || [])[0]?.overUnder) || null;
    const [realXG, publicBetting, priors, conditions, rating] = await Promise.all([
      isPre ? Promise.resolve(null) : fotmobXG(homeRef, awayRef, ev.date),
      actionPublicBetting(homeRef, awayRef),
      isPre ? pregameProjections(homeRef, awayRef) : Promise.resolve(null),
      matchConditions(ev, homeRef, awayRef),
      isPre && COMP.nations ? nationPrior(homeRef, awayRef, { neutral: !!comp0.neutralSite, total: espnTotal }) : Promise.resolve(null),
    ]);
    // persist the pregame projection while still pre; once live/finished, re-attach the saved
    // snapshot so the section stays visible to compare against the actual stats. (scorePrediction
    // only blends priors when state==="pre", so a restored snapshot never alters the live model.)
    let pregame = priors;
    if (isPre && priors) savePregame(ev.id, priors);
    else if (!isPre) {
      const saved = loadPregame(ev.id);
      if (saved) pregame = { ...saved, basis: `${saved.basis || "pre"} · saved pre-kickoff` };
    }
    // goal-expectation calibration factor (learned from settled Total legs). Lazy import — betlog
    // imports from this module, so a static import would create a load-time cycle.
    const gb = await import("./betlog.mjs").then((b) => b.goalsBias().factor).catch(() => 1);
    const view = buildMatchView(ev, sum, liveOdds, realXG, publicBetting, pregame, conditions, gb, rating);
    if (rating) view.rating = rating;
    // the group's "what's at stake" line (tiered competitions only — the key is absent elsewhere)
    if (COMP.leagues) view.stakes = (await stakesByEvent())?.[ev.id] || null;
    if (isPre && view.prediction) freezePrediction(ev, view.prediction);
    // (the scorer projections are built a little further down; they're frozen there)
    // the frozen pre-match call rides along so a live or finished game can show what was predicted
    view.frozen = loadPredStore()[ev.id] || null;
    // pre-match there's no FotMob match page to read form from — take the last five results from
    // the clubs' own fixture lists (any competition)
    if (!view.form) {
      const [fh, fa] = await Promise.all([fotmobRecentForm(homeRef), fotmobRecentForm(awayRef)]);
      if (fh.length || fa.length) view.form = { home: fh, away: fa };
    }
    // league-phase matchday pill (knockout games carry a round tag instead)
    if (!view.round) view.matchday = await fotmobMatchday(homeRef, awayRef, ev.date);
    // formations, per-player ratings and the shot map for the pitch card (pre-match too — the
    // confirmed XIs land about an hour out); same cached FotMob page fetch as the xG above
    view.pitch = await fotmobPitch(homeRef, awayRef, ev.date);
    // a shot line in the play-by-play picks up that shot's FotMob id + xG (the xG chip links to the pitch)
    linkPlaysToShots(view.plays, view.pitch);
    // pre-match per-player projections (model est., display-only) from recent form — feeds both
    // the projected shots-on-target and predicted-scorer sections in the widget
    if (isPre) {
      try {
        // pass each side's opponent so the per-player projection is matchup-adjusted (home
        // players vs the away defence, and vice-versa)
        const [hp, ap] = await Promise.all([fotmobPlayerSOT(homeRef, awayRef), fotmobPlayerSOT(awayRef, homeRef)]);
        if ((hp && hp.length) || (ap && ap.length)) { view.playerProj = { home: hp || [], away: ap || [] }; if (view.prediction) freezePrediction(ev, view.prediction, view.playerProj); }
      } catch { /* best-effort */ }
    }
    // FanDuel's own public player props (computed once): used both for the props section fallback
    // and to show FanDuel's anytime-scorer price next to the model's predicted-scorer %.
    let fd = null;
    try { fd = await fanduelProps(homeRef, awayRef); } catch { fd = null; }
    // player props: prefer The Odds API (multi-book, de-vigged consensus). When it's
    // unavailable (no key / quota / 401), fall back to FanDuel's own public prices.
    let props = null;
    const gameState = comp0.status?.type?.state;
    if (liveOdds?.ev?.id && gameState !== "post") { try { props = await fetchPlayerProps(liveOdds.ev.id, oddsTtlFor(gameState)); } catch { props = null; } }
    if ((!props || (!props.scorers?.length && !props.sot?.length)) && fd && (fd.scorers.length || fd.sot.length)) props = mapFanduelProps(fd);
    view.playerProps = props;
    // FanDuel anytime-goalscorer prices [{ player, ml, implied }] for the predicted-scorer compare
    if (fd && fd.scorers?.length) view.fdScorers = fd.scorers;
    return { match: view, matches, comp: compMeta() };
  } catch (e) {
    return { error: String(e?.message || e), matches: [], comp: compMeta() };
  }
}
