/**
 * CBB Data Collector v1.0
 * Node.js 18+; no third-party packages.
 *
 * Uses public ESPN scoreboard, summary, and standings feeds.
 * ESPN does not guarantee these endpoints as a stable public API.
 *
 * Usage:
 *   node cbb-data-collector.js --season 2027 --through 2027-01-01
 *   node cbb-data-collector.js --season 2027 --from 2026-11-01 --through 2027-01-01
 *   node cbb-data-collector.js --season 2027 --through 2027-01-01 --refresh
 */

"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const BASE = "https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball";
const STANDINGS = "https://site.api.espn.com/apis/v2/sports/basketball/mens-college-basketball/standings";
const DEFAULT_CONCURRENCY = 4;
const RETRIES = 3;
const USER_AGENT = "CBB-Analytics-Data-Collector/1.0 (educational research)";

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const k = argv[i].slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    out[k] = v;
  }
  return out;
}
const cli = args(process.argv.slice(2));
const season = Number(cli.season || new Date().getUTCFullYear());
const today = new Date().toISOString().slice(0, 10);
const through = String(cli.through || today);
const from = String(cli.from || `${season - 1}-11-01`);
const outputDir = path.resolve(String(cli.out || "./cbb-data"));
const force = Boolean(cli.refresh);
const concurrency = Math.max(1, Math.min(8, Number(cli.concurrency || DEFAULT_CONCURRENCY)));

function assertDate(s, label) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) {
    throw new Error(`${label} must be YYYY-MM-DD`);
  }
}
assertDate(from, "--from");
assertDate(through, "--through");
if (from > through) throw new Error("--from must be on or before --through");
if (!Number.isInteger(season) || season < 2000 || season > 2100) throw new Error("Invalid season ending year.");

const isoDates = (a, b) => {
  const out = [];
  for (let d = new Date(`${a}T12:00:00Z`); d <= new Date(`${b}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const safeName = s => String(s).replace(/[^a-zA-Z0-9._-]/g, "_");
async function ensureDir(p) { await fs.mkdir(p, { recursive: true }); }
async function readJson(file, fallback = null) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return fallback; throw e; }
}
async function writeJsonAtomic(file, value) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2));
  await fs.rename(tmp, file);
}
async function fetchJson(url) {
  let last;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, "Accept": "application/json" },
        signal: AbortSignal.timeout(25000)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
      return await response.json();
    } catch (e) {
      last = e;
      if (attempt < RETRIES - 1) await sleep(500 * (2 ** attempt));
    }
  }
  throw last;
}
async function cachedFetch(url, file, maxAgeMs, refresh = false) {
  if (!refresh) {
    const cached = await readJson(file);
    if (cached && Date.now() - cached.cachedAt < maxAgeMs) return cached.data;
  }
  const data = await fetchJson(url);
  await writeJsonAtomic(file, { cachedAt: Date.now(), sourceUrl: url, data });
  return data;
}
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try { results[i] = await fn(items[i], i); }
      catch (error) { results[i] = { __error: error.message }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
function dateKey(iso) { return iso.replaceAll("-", ""); }
function getEventTeams(event) {
  const comp = event.competitions?.[0];
  const competitors = comp?.competitors || [];
  const home = competitors.find(c => c.homeAway === "home") || competitors[0];
  const away = competitors.find(c => c.homeAway === "away") || competitors[1];
  if (!home || !away) return null;
  return { home, away, comp };
}
function isFinal(event) {
  const s = event.status?.type || event.competitions?.[0]?.status?.type || {};
  return s.completed === true || /final/i.test(`${s.name || ""} ${s.description || ""}`);
}
function teamName(c) {
  return c.team?.displayName || c.team?.name || c.team?.shortDisplayName || c.team?.abbreviation || null;
}
function teamId(c) { return c.team?.id ? String(c.team.id) : null; }
function score(c) {
  const n = Number(c.score);
  return Number.isFinite(n) ? n : null;
}
function parseMadeAttempted(value) {
  if (value === null || value === undefined) return [null, null];
  const m = String(value).match(/(-?\d+)\s*[-/]\s*(-?\d+)/);
  return m ? [Number(m[1]), Number(m[2])] : [null, null];
}
function statIndex(stats) {
  const out = {};
  for (const s of (stats || [])) {
    const keys = [s.name, s.abbreviation, s.label, s.displayName].filter(Boolean);
    for (const k of keys) out[String(k).toLowerCase().replace(/[^a-z0-9]/g, "")] = s.displayValue ?? s.value ?? null;
  }
  return out;
}
function firstStat(idx, aliases) {
  for (const alias of aliases) {
    const k = alias.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (idx[k] !== undefined) return idx[k];
  }
  return null;
}
function parseNumber(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace("%", ""));
  return Number.isFinite(n) ? n : null;
}
function extractTeamStats(teamEntry) {
  const idx = statIndex(teamEntry.statistics || teamEntry.stats || []);
  const fg = parseMadeAttempted(firstStat(idx, ["fieldGoalsMade-fieldGoalsAttempted", "fieldGoals", "FG"]));
  const three = parseMadeAttempted(firstStat(idx, ["threePointFieldGoalsMade-threePointFieldGoalsAttempted", "threePointFieldGoals", "3PT"]));
  const ft = parseMadeAttempted(firstStat(idx, ["freeThrowsMade-freeThrowsAttempted", "freeThrows", "FT"]));
  const fgm = fg[0], fga = fg[1], threeMade = three[0], fta = ft[1];
  return {
    fgm, fga, threeMade, fta,
    orb: parseNumber(firstStat(idx, ["offensiveRebounds", "offensiveReboundsTotal", "ORB"])),
    drb: parseNumber(firstStat(idx, ["defensiveRebounds", "defensiveReboundsTotal", "DRB"])),
    rebounds: parseNumber(firstStat(idx, ["totalRebounds", "rebounds", "REB"])),
    turnovers: parseNumber(firstStat(idx, ["totalTurnovers", "turnovers", "TO"])),
    assists: parseNumber(firstStat(idx, [" assists", "assists", "AST"])),
    steals: parseNumber(firstStat(idx, ["steals", "STL"])),
    blocks: parseNumber(firstStat(idx, ["blocks", "BLK"])),
    fouls: parseNumber(firstStat(idx, ["fouls", "personalFouls", "PF"])),
    raw: teamEntry.statistics || teamEntry.stats || []
  };
}
function findBoxscoreTeams(summary, homeId, awayId) {
  const teams = summary.boxscore?.teams || summary.boxscore?.team || [];
  const normalized = teams.map(t => ({
    id: String(t.team?.id || t.id || ""),
    name: t.team?.displayName || t.team?.name || t.displayName || t.name || null,
    stats: extractTeamStats(t)
  }));
  // Match only by ESPN team ID. Never infer home/away from response order.
  const home = normalized.find(t => t.id === String(homeId || ""));
  const away = normalized.find(t => t.id === String(awayId || ""));
  return {
    home: home || null,
    away: away || null
  };
}
function hasPossessionStats(stats) {
  return Boolean(stats) &&
    [stats.fga, stats.fta, stats.orb, stats.turnovers].every(v =>
      v !== null && v !== undefined && Number.isFinite(Number(v))
    );
}

function makeOutcome(event, teams, box) {
  const homeScore = score(teams.home), awayScore = score(teams.away);
  const status = event.status?.type || teams.comp?.status?.type || {};
  return {
    eventId: String(event.id),
    date: event.date ? new Date(event.date).toISOString() : null,
    seasonEndingYear: season,
    homeTeamId: teamId(teams.home),
    homeTeam: teamName(teams.home),
    awayTeamId: teamId(teams.away),
    awayTeam: teamName(teams.away),
    homeScore, awayScore,
    winner: homeScore === null || awayScore === null ? null :
      homeScore === awayScore ? "tie" : homeScore > awayScore ? "home" : "away",
    scoringMarginHome: homeScore === null || awayScore === null ? null : homeScore - awayScore,
    neutralSite: Boolean(teams.comp?.neutralSite || event.neutralSite),
    venue: teams.comp?.venue?.fullName || null,
    status: status.description || status.name || "Final",
    homeStats: box?.home?.stats || null,
    awayStats: box?.away?.stats || null,
    source: "ESPN public scoreboard/summary",
    sourceEventId: String(event.id),
    collectedAt: new Date().toISOString()
  };
}
function engineRows(outcome) {
  if (outcome.homeScore === null || outcome.awayScore === null) return [];
  const h = outcome.homeStats || {}, a = outcome.awayStats || {};
  const shared = {
    date: outcome.date,
    location: outcome.neutralSite ? "N" : null
  };
  const mk = (side, own, opp, ownScore, oppScore, location) => ({
    ...shared,
    team: side === "home" ? outcome.homeTeam : outcome.awayTeam,
    teamId: side === "home" ? outcome.homeTeamId : outcome.awayTeamId,
    opponent: side === "home" ? outcome.awayTeam : outcome.homeTeam,
    opponentId: side === "home" ? outcome.awayTeamId : outcome.homeTeamId,
    location,
    points: ownScore,
    opponentPoints: oppScore,
    fgm: own.fgm, fga: own.fga, threeMade: own.threeMade, fta: own.fta,
    orb: own.orb,
    opponentDrb: opp.drb,
    turnovers: own.turnovers,
    opponentFga: opp.fga,
    opponentFta: opp.fta,
    opponentOrb: opp.orb,
    opponentTurnovers: opp.turnovers,
    sourceEventId: outcome.eventId
  });
  return [
    mk("home", h, a, outcome.homeScore, outcome.awayScore, outcome.neutralSite ? "N" : "H"),
    mk("away", a, h, outcome.awayScore, outcome.homeScore, outcome.neutralSite ? "N" : "A")
  ];
}
function flattenStandings(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const x of node) flattenStandings(x, out); return out; }
  if (node.team?.id) out.push({
    id: String(node.team.id),
    name: node.team.displayName || node.team.name || node.team.shortDisplayName,
    abbreviation: node.team.abbreviation || null,
    location: node.team.location || null,
    conference: node.group?.name || node.team.groups?.[0]?.name || null
  });
  for (const [k, v] of Object.entries(node)) {
    if (k === "team") continue;
    if (v && typeof v === "object") flattenStandings(v, out);
  }
  return out;
}

async function main() {
  await ensureDir(outputDir);
  const cacheDir = path.join(outputDir, "cache", String(season));
  const summaryDir = path.join(cacheDir, "summaries");
  const scoreDir = path.join(cacheDir, "scoreboards");
  await ensureDir(summaryDir);
  await ensureDir(scoreDir);

  console.log(`CBB Data Collector v1.0 | season ${season} | ${from} through ${through}`);
  const standingsUrl = `${STANDINGS}?season=${season}&group=50`;
  let standings;
  try {
    standings = await cachedFetch(standingsUrl, path.join(cacheDir, "standings.json"), 24 * 3600e3, force);
  } catch (e) {
    console.warn(`WARNING: Division I membership fetch failed: ${e.message}`);
    standings = null;
  }
  let d1Teams = standings ? flattenStandings(standings).filter((x, i, a) => a.findIndex(y => y.id === x.id) === i) : [];
  if (!d1Teams.length) console.warn("WARNING: No D-I membership list discovered. Results will still be collected, but team classification is incomplete.");

  const dates = isoDates(from, through);
  const scoreboardResults = await pool(dates, concurrency, async date => {
    const url = `${BASE}/scoreboard?dates=${dateKey(date)}&groups=50&limit=1000`;
    const file = path.join(scoreDir, `${date}.json`);
    const data = await cachedFetch(url, file, 6 * 3600e3, force);
    return { date, events: data.events || [] };
  });
  const scoreboardErrors = scoreboardResults.filter(x => x?.__error);
  const events = scoreboardResults.flatMap(x => x && !x.__error ? x.events : []);
  const unique = new Map();
  for (const e of events) if (e.id) unique.set(String(e.id), e);
  const finals = [...unique.values()].filter(isFinal).filter(e => {
    const t = getEventTeams(e);
    return t && score(t.home) !== null && score(t.away) !== null;
  });
  console.log(`Discovered ${unique.size} events; ${finals.length} completed games with final scores.`);

  const summaryResults = await pool(finals, concurrency, async event => {
    const id = String(event.id);
    const file = path.join(summaryDir, `${safeName(id)}.json`);
    const url = `${BASE}/summary?event=${encodeURIComponent(id)}`;
    const summary = await cachedFetch(url, file, force ? 0 : 3 * 24 * 3600e3, force);
    return { event, summary };
  });

    const summaryErrors = summaryResults.filter(x => x?.__error);
  const summariesById = new Map(
    summaryResults
      .filter(x => x && !x.__error && x.event)
      .map(x => [String(x.event.id), x.summary])
  );

  const outcomes = [];
  const engine = [];
  const missingBoxscores = [];
  const incompleteBoxscoreEventIds = [];
  let gamesWithSummary = 0;

  for (const event of finals) {
    const teams = getEventTeams(event);
    if (!teams) continue;

    const summary = summariesById.get(String(event.id));
    let box = { home: null, away: null };

    if (summary) {
      gamesWithSummary++;
      box = findBoxscoreTeams(
        summary,
        teamId(teams.home),
        teamId(teams.away)
      );
    }

    if (!box.home || !box.away) {
      missingBoxscores.push(String(event.id));
    } else if (
      !hasPossessionStats(box.home.stats) ||
      !hasPossessionStats(box.away.stats)
    ) {
      incompleteBoxscoreEventIds.push(String(event.id));
    }

    const outcome = makeOutcome(event, teams, box);
    outcomes.push(outcome);
    engine.push(...engineRows(outcome));
  }

  outcomes.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.eventId.localeCompare(b.eventId));
  const d1Ids = new Set(d1Teams.map(t => t.id));
  const d1OutcomeCount = outcomes.filter(g => d1Ids.has(g.homeTeamId) && d1Ids.has(g.awayTeamId)).length;
  const meta = {
    collector: "CBB Data Collector",
    version: "1.0.0",
    seasonEndingYear: season,
    requestedFrom: from,
    requestedThrough: through,
    collectedAt: new Date().toISOString(),
    source: "ESPN public scoreboard, summary, and standings endpoints",
    sourceContract: "Unofficial public endpoints; response shapes and availability may change.",
    discoveredDivisionITeams: d1Teams.length,
    discoveredEvents: unique.size,
    completedGamesWithScores: finals.length,
    gamesWithSummary,
    gamesBetweenDiscoveredDivisionITeams: d1OutcomeCount,
    engineRows: engine.length,
    missingBoxscoreEventIds: missingBoxscores,
    incompleteBoxscoreEventIds,
    scoreboardErrors: scoreboardErrors.map(x => x.__error),
    summaryErrors: summaryErrors.map(x => x.__error),
    coverageWarnings: [
      ...(d1Teams.length === 0 ? ["Division I membership was not confirmed."] : []),
      ...(missingBoxscores.length ? [`${missingBoxscores.length} completed games had no matching team box-score rows.`] : []),
      ...(incompleteBoxscoreEventIds.length ? [`${incompleteBoxscoreEventIds.length} completed games had incomplete possession statistics and were excluded from efficiency calculations.`] : []),
      ...(summaryErrors.length ? [`${summaryErrors.length} game summaries failed and can be retried on the next run.`] : []),
      ...(scoreboardErrors.length ? [`${scoreboardErrors.length} daily scoreboard requests failed.`] : [])
    ]
  };

  // Do not replace the last good output if this run returned no completed games.
  if (!outcomes.length) {
    throw new Error("No completed game outcomes were collected. Existing output was not replaced.");
  }
  await writeJsonAtomic(path.join(outputDir, `division1-teams-${season}.json`), {
    seasonEndingYear: season, source: "ESPN standings", teams: d1Teams
  });
  await writeJsonAtomic(path.join(outputDir, `game-outcomes-${season}.json`), {
    meta, games: outcomes
  });
  await writeJsonAtomic(path.join(outputDir, `games-for-engine-${season}.json`), engine);
  await writeJsonAtomic(path.join(outputDir, `collector-report-${season}.json`), meta);

  console.log(`Saved ${outcomes.length} game outcomes and ${engine.length} team-game rows.`);
  console.log(`D-I teams discovered: ${d1Teams.length}; D-I vs D-I games: ${d1OutcomeCount}`);
  console.log(`Output folder: ${outputDir}`);
  if (meta.coverageWarnings.length) {
    console.log("Coverage warnings:");
    for (const warning of meta.coverageWarnings) console.log(` - ${warning}`);
  }
}
main().catch(error => {
  console.error(`Collector failed: ${error.message}`);
  process.exitCode = 1;
});
