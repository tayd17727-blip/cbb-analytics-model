/**
 * CBB Team Rating Engine v1.0
 * Descriptive team-strength analytics for NCAA Division I men's basketball.
 *
 * Input: one row per team per completed game, with both teams represented.
 * No external dependencies. CommonJS module for Node/Express projects.
 */

"use strict";

const DEFAULTS = {
  adjustmentIterations: 30,
  recentGames: 10,
  recentLastFiveWeight: 0.4,
  shrinkageGames: 8,
  opponentRatingShrinkageGames: 8,
  homeAwayMinimumGames: 4
};

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  return Number.isFinite(Number(v)) ? Number(v) : null;
};
const mean = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function possessions(fga, fta, orb, turnovers) {
  if ([fga, fta, orb, turnovers].some(v => num(v) === null)) return null;
  return fga + 0.44 * fta - orb + turnovers;
}

function zScores(values) {
  const valid = values.filter(Number.isFinite);
  const avg = mean(valid);
  const variance = valid.length > 1
    ? valid.reduce((s, x) => s + (x - avg) ** 2, 0) / (valid.length - 1)
    : 0;
  const sd = Math.sqrt(variance);
  return values.map(v => Number.isFinite(v) && sd > 0 ? (v - avg) / sd : 0);
}

function prepareGames(rows) {
  if (!Array.isArray(rows)) throw new TypeError("games must be an array");
  return rows.map((r, index) => {
    const team = String(r.team || "").trim();
    const opponent = String(r.opponent || "").trim();
    if (!team || !opponent) throw new Error(`Game row ${index} needs team and opponent`);
    const ownPoss = possessions(num(r.fga), num(r.fta), num(r.orb), num(r.turnovers));
    const oppPoss = possessions(
      num(r.opponentFga), num(r.opponentFta),
      num(r.opponentOrb), num(r.opponentTurnovers)
    );
    const poss = ownPoss !== null && oppPoss !== null
      ? (ownPoss + oppPoss) / 2
      : null;
    const points = num(r.points);
    const opponentPoints = num(r.opponentPoints);
    const oe = poss > 0 && points !== null ? points / poss * 100 : null;
    const de = poss > 0 && opponentPoints !== null ? opponentPoints / poss * 100 : null;

    const fga = num(r.fga), fgm = num(r.fgm), threes = num(r.threeMade);
    const efg = fga > 0 && fgm !== null && threes !== null
      ? (fgm + 0.5 * threes) / fga : null;
    const tovDenom = fga !== null && num(r.fta) !== null && num(r.turnovers) !== null
      ? fga + 0.44 * num(r.fta) + num(r.turnovers) : null;
    const tovRate = tovDenom > 0 ? num(r.turnovers) / tovDenom : null;
    const orbDenom = num(r.orb) !== null && num(r.opponentDrb) !== null
      ? num(r.orb) + num(r.opponentDrb) : null;
    const orbRate = orbDenom > 0 ? num(r.orb) / orbDenom : null;
    const ftr = fga > 0 && num(r.fta) !== null ? num(r.fta) / fga : null;

    return {
      ...r, team, opponent, date: r.date ? new Date(r.date) : null,
      points, opponentPoints, possessions: poss, oe, de,
      efg, tovRate, orbRate, ftr,
      location: ["H", "A", "N"].includes(r.location) ? r.location : "N"
    };
  }).filter(g => g.points !== null && g.opponentPoints !== null);
}

function aggregateTeams(games) {
  const map = new Map();
  for (const g of games) {
    if (!map.has(g.team)) map.set(g.team, []);
    map.get(g.team).push(g);
  }
  return map;
}

function weightedAverage(items, valueKey, weightFn = () => 1) {
  let total = 0, weights = 0;
  for (const item of items) {
    const value = item[valueKey];
    if (!Number.isFinite(value)) continue;
    const w = weightFn(item);
    total += value * w;
    weights += w;
  }
  return weights ? total / weights : null;
}

function buildBase(teamGames) {
  const result = new Map();
  for (const [team, games] of teamGames) {
    const sorted = [...games].sort((a, b) =>
      (a.date?.getTime() || 0) - (b.date?.getTime() || 0)
    );
    const withPoss = sorted.filter(g => g.oe !== null && g.de !== null);
    result.set(team, {
      team, games: sorted, played: sorted.length,
    efficiencyGames: withPoss.length,  wins: sorted.filter(g => g.points > g.opponentPoints).length,
      losses: sorted.filter(g => g.points < g.opponentPoints).length,
      rawOE: mean(withPoss.map(g => g.oe)),
      rawDE: mean(withPoss.map(g => g.de)),
      rawNet: mean(withPoss.map(g => g.oe - g.de)),
      efg: weightedAverage(sorted, "efg"),
      tovRate: weightedAverage(sorted, "tovRate"),
      orbRate: weightedAverage(sorted, "orbRate"),
      ftr: weightedAverage(sorted, "ftr"),
      away: sorted.filter(g => g.location === "A"),
      neutral: sorted.filter(g => g.location === "N"),
      home: sorted.filter(g => g.location === "H"),
      sorted
    });
  }
  return result;
}

/**
 * Iterative opponent adjustment:
 * game offense is scaled by league-average defense / opponent defense;
 * game defense is scaled by league-average offense / opponent offense.
 * Iteration allows opponent ratings to adjust recursively.
 */
function adjustForOpponents(
  base,
  iterations = DEFAULTS.adjustmentIterations,
  opponentShrinkageGames = DEFAULTS.opponentRatingShrinkageGames
) {
  const teams = [...base.keys()];
  const leagueOE = mean(teams.map(t => base.get(t).rawOE).filter(Number.isFinite));
  const leagueDE = mean(teams.map(t => base.get(t).rawDE).filter(Number.isFinite));
  let adjOE = new Map(teams.map(t => [t, base.get(t).rawOE ?? leagueOE]));
  let adjDE = new Map(teams.map(t => [t, base.get(t).rawDE ?? leagueDE]));

  // Re-center each iteration on the league baseline and damp updates.
  // Without this anchor, repeated multiplicative adjustments drift in scale.
  const damping = 0.5;
  for (let step = 0; step < iterations; step++) {
    const nextOE = new Map(), nextDE = new Map();
    for (const team of teams) {
      const games = base.get(team).sorted;
      const off = [], def = [];
      for (const g of games) {
        const opponentBase = base.get(g.opponent);
        const opponentReliability = opponentBase
          ? opponentBase.efficiencyGames /
            (opponentBase.efficiencyGames + Math.max(0, opponentShrinkageGames))
          : 0;
        const rawOppDE = adjDE.get(g.opponent);
        const rawOppOE = adjOE.get(g.opponent);
        // Pull small-sample opponent ratings toward the league average before
        // using them to adjust a game. This limits early-season feedback loops.
        const oppDE = Number.isFinite(rawOppDE)
          ? leagueDE + (rawOppDE - leagueDE) * opponentReliability
          : leagueDE;
        const oppOE = Number.isFinite(rawOppOE)
          ? leagueOE + (rawOppOE - leagueOE) * opponentReliability
          : leagueOE;
        if (g.oe !== null && Number.isFinite(oppDE) && oppDE > 0)
          off.push(g.oe * leagueDE / oppDE);
        if (g.de !== null && Number.isFinite(oppOE) && oppOE > 0)
          def.push(g.de * leagueOE / oppOE);
      }
      nextOE.set(team, mean(off) ?? adjOE.get(team));
      nextDE.set(team, mean(def) ?? adjDE.get(team));
    }

    const meanNextOE = mean([...nextOE.values()].filter(Number.isFinite));
    const meanNextDE = mean([...nextDE.values()].filter(Number.isFinite));
    const scaleOE = meanNextOE > 0 ? leagueOE / meanNextOE : 1;
    const scaleDE = meanNextDE > 0 ? leagueDE / meanNextDE : 1;
    const anchoredOE = new Map(), anchoredDE = new Map();

    for (const team of teams) {
      const oldOE = adjOE.get(team);
      const oldDE = adjDE.get(team);
      const targetOE = nextOE.get(team) * scaleOE;
      const targetDE = nextDE.get(team) * scaleDE;
      anchoredOE.set(team, damping * oldOE + (1 - damping) * targetOE);
      anchoredDE.set(team, damping * oldDE + (1 - damping) * targetDE);
    }
    adjOE = anchoredOE;
    adjDE = anchoredDE;
  }
  return { adjOE, adjDE, leagueOE, leagueDE };
}

function calculateTeamRatings(inputRows, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const games = prepareGames(inputRows);
  const teamGames = aggregateTeams(games);
  const base = buildBase(teamGames);
  const adjusted = adjustForOpponents(
    base,
    opts.adjustmentIterations,
    opts.opponentRatingShrinkageGames
  );
  const teams = [...base.keys()];

  // Opponent-adjusted four-factor score. Defensive values are opponent rates
  // when available; v1.0 uses team offensive factors until defensive box-score
  // factor fields are supplied by the feed.
  const factorRaw = teams.map(t => {
    const b = base.get(t);
    if ([b.efg, b.tovRate, b.orbRate, b.ftr].some(v => v === null)) return null;
    return b.efg * 0.40 - b.tovRate * 0.25
      + b.orbRate * 0.20 + b.ftr * 0.15;
  });
  const factorZ = zScores(factorRaw);

  const net = teams.map(t => (adjusted.adjOE.get(t) ?? adjusted.leagueOE)
    - (adjusted.adjDE.get(t) ?? adjusted.leagueDE));
  const netZ = zScores(net);
  const offZ = zScores(teams.map(t => adjusted.adjOE.get(t)));
  const defZ = zScores(teams.map(t => -(adjusted.adjDE.get(t))));

  const recentRaw = teams.map(t => {
    const gs = base.get(t).sorted.slice(-opts.recentGames);
    if (!gs.length) return null;
    const last5 = gs.slice(-5);
    const r10 = mean(gs.filter(g => g.oe !== null && g.de !== null)
      .map(g => g.oe - g.de));
    const r5 = mean(last5.filter(g => g.oe !== null && g.de !== null)
      .map(g => g.oe - g.de));
    if (r10 === null && r5 === null) return null;
    return (r5 ?? r10) * opts.recentLastFiveWeight
      + (r10 ?? r5) * (1 - opts.recentLastFiveWeight);
  });
  const recentZ = zScores(recentRaw.map(v => v ?? 0));

  const awayRaw = teams.map(t => {
    // Only true road games belong in the away-performance adjustment.
    // Neutral-site games remain in overall efficiency, but are not road games.
    const gs = base.get(t).away.filter(g => g.oe !== null && g.de !== null);
    if (gs.length < opts.homeAwayMinimumGames) return null;
    return mean(gs.map(g => g.oe - g.de));
  });
  const awayZ = zScores(awayRaw.map(v => v ?? 0));

  // Schedule strength is reported independently to avoid double-counting it
  // in the core score after opponent adjustment.
  const sosRaw = teams.map(t => {
    const opponents = base.get(t).sorted
      .map(g => net[teams.indexOf(g.opponent)])
      .filter(Number.isFinite);
    return mean(opponents);
  });
  const sosZ = zScores(sosRaw.map(v => v ?? 0));

  const rows = teams.map((team, i) => {
    const b = base.get(team);
    const components = {
      adjustedOffense: offZ[i],
      adjustedDefense: defZ[i],
      fourFactors: factorZ[i],
      recentForm: recentZ[i],
      awayNeutral: awayRaw[i] === null ? 0 : awayZ[i]
    };
    const weightedZ =
      0.35 * components.adjustedOffense +
      0.35 * components.adjustedDefense +
      0.15 * components.fourFactors +
      0.10 * components.recentForm +
      0.05 * components.awayNeutral;

    // Shrink very early/small samples toward the Division I average.
    const reliability = b.efficiencyGames / (b.efficiencyGames + opts.shrinkageGames);
    const tqi = 50 + 10 * weightedZ * reliability;

    return {
      team,
      record: `${b.wins}-${b.losses}`,
      gamesPlayed: b.played,
      teamQualityIndex: Number(clamp(tqi, 0, 100).toFixed(2)),
      adjustedOffensiveEfficiency: round(adjusted.adjOE.get(team)),
      adjustedDefensiveEfficiency: round(adjusted.adjDE.get(team)),
      adjustedNetEfficiency: round((adjusted.adjOE.get(team) ?? 0) - (adjusted.adjDE.get(team) ?? 0)),
      strengthOfSchedule: round(sosRaw[i]),
      strengthOfScheduleZ: round(sosZ[i]),
      fourFactors: {
        effectiveFieldGoalPct: pct(b.efg),
        turnoverRate: pct(b.tovRate),
        offensiveReboundRate: pct(b.orbRate),
        freeThrowRate: round(b.ftr)
      },
      recentNetEfficiency: round(recentRaw[i]),
      awayGames: b.away.length,
      neutralGames: b.neutral.length,
      // Backward-compatible field: historical name counted both away and neutral.
      awayNeutralGames: b.away.length + b.neutral.length,
      homeGames: b.home.length,
      efficiencyGames: b.efficiencyGames,sampleReliability: Number(reliability.toFixed(3)),
      components: Object.fromEntries(Object.entries(components).map(([k, v]) => [k, round(v)])),
      dataWarnings: [
        ...(b.rawOE === null ? ["Possession/efficiency data unavailable"] : []),
        ...([b.efg, b.tovRate, b.orbRate, b.ftr].some(v => v === null)
        ? ["Four-factor data incomplete"] : []),
        ...(b.away.length < opts.homeAwayMinimumGames ? ["Limited true-away sample"] : [])
      ]
    };
  });

  rows.sort((a, b) => b.teamQualityIndex - a.teamQualityIndex);
  rows.forEach((r, i) => { r.rank = i + 1; });
  return {
    model: "CBB Team Rating Engine",
    version: "1.0.0",
    generatedAt: new Date().toISOString(),
    teamsRated: rows.length,
    methodology: {
      weights: {
        adjustedOffense: 0.35, adjustedDefense: 0.35,
        fourFactors: 0.15, recentForm: 0.10, awayNeutral: 0.05
      },
      strengthOfSchedule: "Reported separately; opponent adjustment already accounts for opponent quality.",
      tqiScale: "50 is the field average; 10 points represent one weighted standard deviation before sample shrinkage.",
      note: "Descriptive team-strength index, not a game-outcome forecast. The away-performance component uses true road games only; neutral-site games contribute to overall efficiency but are not classified as away games."
    },
    ratings: rows
  };
}

function round(v) {
  return Number.isFinite(v) ? Number(v.toFixed(3)) : null;
}
function pct(v) {
  return Number.isFinite(v) ? Number((v * 100).toFixed(1)) : null;
}

module.exports = { calculateTeamRatings };
