// The Plays tab's data path: lib.buildPlays over a captured ESPN summary (UCL 401915403,
// Fenerbahce 2-2 Slavia Prague, finished 2026-10-20) and lib.linkPlaysToShots over the FotMob
// shot map captured for the same game. No network: both fixtures are on disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.COMPETITION = "ucl";
const { buildPlays, linkPlaysToShots, buildMatchView } = await import("../lib.mjs");

const fx = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));
const sum = fx("espn-summary-401915403.json");
const pitch = fx("pitch-401915403.json");
const comp = sum.header.competitions[0];
const home = comp.competitors.find((c) => c.homeAway === "home");
const away = comp.competitors.find((c) => c.homeAway === "away");
const plays = () => buildPlays(sum, home, away);

test("every commentary line becomes a play, newest first", () => {
  const p = plays();
  assert.equal(p.length, sum.commentary.length); // 118: none dropped
  assert.equal(p.length, 118);
  for (let i = 1; i < p.length; i++) assert.ok(p[i - 1].seq > p[i].seq, `seq order at ${i}`);
  assert.match(p[0].text, /^Match ends/);
  assert.equal(p[0].kind, "end");
  assert.equal(p[p.length - 1].kind, "other"); // "Lineups are announced…"
});

test("minute sort key handles stoppage time and the second-half restart", () => {
  const p = plays();
  for (let i = 1; i < p.length; i++) assert.ok(p[i - 1].sort >= p[i].sort, `sort non-increasing at ${i}: ${p[i - 1].minute} vs ${p[i].minute}`);
  const by = (seq) => p.find((x) => x.seq === seq);
  assert.equal(by(53).minute, "45'+3'");
  assert.ok(by(53).sort > by(48).sort, "45'+3' after 45'");
  assert.ok(by(50).sort > by(48).sort, "45'+1' after 45'");
  // the second half's "45'" kickoff sorts after the first half's "45'+3'" — period is in the key
  assert.equal(by(55).kind, "kickoff");
  assert.equal(by(55).minute, "45'");
  assert.ok(by(55).sort > by(54).sort);
  assert.ok(by(111).sort > by(109).sort, "90'+1' after 90'");
});

test("kinds come from ESPN's play type, with the text as fallback", () => {
  const p = plays();
  const n = (k) => p.filter((x) => x.kind === k).length;
  assert.equal(n("goal"), 4);
  assert.equal(n("save"), 4);   // shot-on-target ("Attempt saved")
  assert.equal(n("shot"), 22);  // 14 off target + 8 blocked
  assert.equal(n("card"), 4);
  assert.equal(n("sub"), 10);
  assert.equal(n("corner"), 8);
  assert.equal(n("offside"), 2);
  assert.equal(n("foul"), 52);  // 50 foul lines + 2 handballs
  assert.equal(n("kickoff"), 2);
  assert.equal(n("half"), 2);   // "First Half ends" / "Second Half ends" — text only, no play
  assert.equal(n("end"), 1);
  const kinds = new Set(["goal", "shot", "save", "card", "sub", "foul", "corner", "offside", "var", "penalty", "kickoff", "half", "end", "other"]);
  for (const x of p) assert.ok(kinds.has(x.kind), x.kind);
  assert.equal(p.find((x) => x.seq === 54).kind, "half");
});

test("team attribution is by ESPN team id, through the keyEvents, else teams.mjs", () => {
  const p = plays();
  const by = (seq) => p.find((x) => x.seq === seq);
  assert.equal(by(3).teamAbbr, "FEN");  // Aydin goal (keyEvent → team id 436)
  assert.equal(by(12).teamAbbr, "SLP"); // Provod goal (keyEvent → team id 494)
  assert.equal(by(2).teamAbbr, "SLP");  // offside — no keyEvent, name through teams.mjs
  assert.equal(by(0).teamAbbr, "");     // lineups line: no team
  // every action line (not kickoff / half / end / notices) has a side
  const actions = p.filter((x) => !["kickoff", "half", "end", "other"].includes(x.kind));
  assert.ok(actions.every((x) => x.teamAbbr === "FEN" || x.teamAbbr === "SLP"));
  assert.deepEqual(by(21).players, ["Kojo Peprah Oppong", "Nathan Aké"]);
});

test("key moments are flagged: keyEvents by id, plus half and full time", () => {
  const p = plays();
  const keys = p.filter((x) => x.key);
  assert.equal(keys.filter((x) => x.kind === "goal").length, 4);
  assert.equal(keys.filter((x) => x.kind === "card").length, 4);
  assert.equal(keys.filter((x) => x.kind === "sub").length, 10);
  assert.equal(keys.filter((x) => x.kind === "half").length, 2);
  assert.equal(keys.filter((x) => x.kind === "end").length, 1);
  assert.equal(keys.filter((x) => x.kind === "kickoff").length, 2);
  // fouls and ordinary shots are not keyEvents
  assert.ok(!p.some((x) => x.key && (x.kind === "foul" || x.kind === "shot")));
});

test("a shot line links to the same player's FotMob shot within a minute", () => {
  const p = linkPlaysToShots(plays(), pitch);
  const kacor = p.find((x) => x.kind === "goal" && x.players[0] === "Pavel Kacor");
  const shot = pitch.shots.find((s) => s.id === kacor.shotId);
  assert.ok(shot, "linked");
  assert.equal(shot.player, "Pavel Kačor"); // accents folded through teams.mjs, equality not substring
  assert.equal(kacor.xg, Math.round(shot.xg * 1000) / 1000);
  // reversed name order still links ("Nene Dorgeles" on ESPN, "Dorgeles Nene" on FotMob)
  const nene = p.filter((x) => x.players[0] === "Nene Dorgeles" && x.shotId != null);
  assert.equal(nene.length, 2);
  // each FotMob shot links at most once, and only shot kinds carry a link
  const ids = p.filter((x) => x.shotId != null).map((x) => x.shotId);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(p.filter((x) => x.shotId != null).every((x) => ["goal", "shot", "save"].includes(x.kind)));
  assert.equal(ids.length, 30);
});

test("no surname-substring links: a different player with an overlapping name doesn't match", () => {
  const p = plays();
  const fake = { shots: [{ id: 1, side: "away", player: "Provodnik", min: 15, minAdded: 0, xg: 0.5 }] };
  linkPlaysToShots(p, fake);
  assert.ok(!p.some((x) => x.shotId === 1));
});

test("empty and malformed payloads give no plays and no error", () => {
  assert.deepEqual(buildPlays({}, home, away), []);
  assert.deepEqual(buildPlays({ commentary: null }, home, away), []);
  assert.deepEqual(buildPlays({ commentary: "nope" }, home, away), []);
  assert.deepEqual(buildPlays(null, home, away), []);
  assert.deepEqual(buildPlays({ commentary: [{ sequence: 0 }, null] }, home, away), []);
  assert.deepEqual(linkPlaysToShots([], pitch), []);
  const p = plays();
  assert.equal(linkPlaysToShots(p, null), p);
  assert.ok(!p.some((x) => "shotId" in x));
  // and the match view carries plays: [] when ESPN sent no commentary
  const ev = { id: sum.header.id, date: comp.date, season: sum.header.season, competitions: sum.header.competitions };
  const { commentary, ...rest } = sum;
  assert.deepEqual(buildMatchView(ev, rest, null).plays, []);
  assert.equal(buildMatchView(ev, sum, null).plays.length, 118);
});
