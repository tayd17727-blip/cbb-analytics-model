/**
 * CBB walk-forward backtest.
 * For each game date, ratings are rebuilt using only games completed before that date.
 * No same-day or future results are used in a prediction.
 */
"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { calculateTeamRatings } = require("./cbb-rating-engine");

const args = process.argv.slice(2);
const getArg = (key, fallback) => {
  const i = args.indexOf("--" + key);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const season = Number(getArg("season", "2027"));
const dir = path.resolve(getArg("data", "./cbb-data"));
const minPriorGames = Number(getArg("min-games", "4"));
const homeCourt = Number(getArg("home-court", "3"));

const num = v => v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
const poss = r => {
  const vals = [r.fga, r.fta, r.orb, r.turnovers, r.opponentFga, r.opponentFta, r.opponentOrb, r.opponentTurnovers].map(num);
  if (vals.some(v => v === null)) return null;
  return ((vals[0] + .44 * vals[1] - vals[2] + vals[3]) +
    (vals[4] + .44 * vals[5] - vals[6] + vals[7])) / 2;
};
const mean = xs => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
const stddev = xs => {
  if (xs.length < 2) return 0;
  const avg = mean(xs);
  return Math.sqrt(mean(xs.map(x => (x - avg) ** 2)) || 0);
};

async function main() {
  const [teamDoc, rows] = await Promise.all([
    JSON.parse(await fs.readFile(path.join(dir, `division1-teams-${season}.json`), "utf8")),
    JSON.parse(await fs.readFile(path.join(dir, `games-for-engine-${season}.json`), "utf8"))
  ]);
  const d1 = new Set((teamDoc.teams || []).map(t => String(t.id)));
  const eligible = rows.filter(r => d1.has(String(r.teamId)) && d1.has(String(r.opponentId)));
  const events = new Map();
  for (const r of eligible) {
    if (!r.sourceEventId || !r.date) continue;
    if (!events.has(String(r.sourceEventId))) events.set(String(r.sourceEventId), []);
    events.get(String(r.sourceEventId)).push(r);
  }
  const games = [...events.values()].map(pair => {
    const home = pair.find(r => r.location === "H");
    const away = pair.find(r => r.location === "A");
    const neutral = pair.find(r => r.location === "N");
    if (home && away) return { date: home.date.slice(0, 10), home, away, neutral: false };
    if (neutral && pair.length >= 2) {
      const other = pair.find(r => r.teamId !== neutral.teamId);
      if (other) return { date: neutral.date.slice(0, 10), home: neutral, away: other, neutral: true };
    }
    return null;
  }).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date));

  const dates = [...new Set(games.map(g => g.date))].sort();
  const predictions = [];
  const skipped = { insufficientHistory: 0, missingRatings: 0, unmatchedEvents: events.size - games.length };
  for (const date of dates) {
    const training = eligible.filter(r => String(r.date).slice(0, 10) < date);
    if (!training.length) continue;
    const report = calculateTeamRatings(training);
    const ratingMap = new Map(report.ratings.map(r => [r.team, r]));
    const teamHistory = new Map();
    for (const r of training) {
      if (!teamHistory.has(r.team)) teamHistory.set(r.team, []);
      teamHistory.get(r.team).push(r);
    }
    const trainingPace = mean(training.map(poss).filter(v => v !== null && v > 0));
    if (!trainingPace) continue;
    for (const g of games.filter(x => x.date === date)) {
      const h = g.home, a = g.away;
      const hHist = teamHistory.get(h.team) || [];
      const aHist = teamHistory.get(a.team) || [];
      const hEff = hHist.filter(r => poss(r) !== null).length;
      const aEff = aHist.filter(r => poss(r) !== null).length;
      if (hEff < minPriorGames || aEff < minPriorGames) {
        skipped.insufficientHistory++;
        continue;
      }
      const hr = ratingMap.get(h.team), ar = ratingMap.get(a.team);
      if (!hr || !ar || !Number.isFinite(hr.adjustedNetEfficiency) || !Number.isFinite(ar.adjustedNetEfficiency)) {
        skipped.missingRatings++;
        continue;
      }
      const actual = Number(h.points) - Number(h.opponentPoints);
      const hca = g.neutral ? 0 : homeCourt;
      const ratingPred = (hr.adjustedNetEfficiency - ar.adjustedNetEfficiency) * trainingPace / 100 + hca;
      const pregameStrengths = [...ratingMap.values()]
        .filter(r => Number.isFinite(r.adjustedNetEfficiency))
        .map(r => r.adjustedNetEfficiency).sort((x, y) => x - y);
      const strengthPercentile = value => {
        if (!pregameStrengths.length) return null;
        let below = 0;
        for (const strength of pregameStrengths) if (strength < value) below++;
        return below / pregameStrengths.length;
      };
      const homeOpponentStrengthPercentile = strengthPercentile(ar.adjustedNetEfficiency);
      const awayOpponentStrengthPercentile = strengthPercentile(hr.adjustedNetEfficiency);
      const hMargin = mean(hHist.map(r => Number(r.points) - Number(r.opponentPoints)));
      const aMargin = mean(aHist.map(r => Number(r.points) - Number(r.opponentPoints)));
      const hRel = hEff / (hEff + 8), aRel = aEff / (aEff + 8);
      const baselinePred = (hMargin * hRel - aMargin * aRel) + hca;

      // Experimental dominance signal: prior scoring margins adjusted for the
      // opponent's pregame adjusted-net rating and venue, using training data only.
      const neutralizedMargin = r => {
        const opponentRating = ratingMap.get(r.opponent);
        const opponentNet = Number.isFinite(opponentRating?.adjustedNetEfficiency)
          ? opponentRating.adjustedNetEfficiency : 0;
        const venue = r.location === "H" ? homeCourt : r.location === "A" ? -homeCourt : 0;
        return Number(r.points) - Number(r.opponentPoints)
          + opponentNet * trainingPace / 100 - venue;
      };
      const hAdjustedMargins = hHist.map(neutralizedMargin).filter(Number.isFinite);
      const aAdjustedMargins = aHist.map(neutralizedMargin).filter(Number.isFinite);
      const leagueAdjustedMargins = training.map(neutralizedMargin).filter(Number.isFinite);
      const hDom = mean(hAdjustedMargins);
      const aDom = mean(aAdjustedMargins);
      const dominancePred = hDom - aDom + hca;

      // Repeated-dominance rates count prior opponent-adjusted performances
      // above fixed thresholds. Rates are shrunk toward the prior league rate.
      const dominancePriorGames = 8;
      const leagueRate = threshold => leagueAdjustedMargins.length
        ? leagueAdjustedMargins.filter(m => m >= threshold).length / leagueAdjustedMargins.length : 0;
      const shrunkDominanceRate = (margins, threshold) => {
        const priorRate = leagueRate(threshold);
        const count = margins.filter(m => m >= threshold).length;
        return (count + dominancePriorGames * priorRate) / (margins.length + dominancePriorGames);
      };
      const repeatRates = {};
      for (const threshold of [10, 20, 30]) {
        repeatRates[threshold] = {
          home: shrunkDominanceRate(hAdjustedMargins, threshold),
          away: shrunkDominanceRate(aAdjustedMargins, threshold)
        };
      }

      // Consistency is treated as forecast confidence, not team strength:
      // unusually volatile prior margins cause a modest shrink toward zero.
      const leagueMarginSd = stddev(leagueAdjustedMargins);
      const homeMarginSd = stddev(hAdjustedMargins);
      const awayMarginSd = stddev(aAdjustedMargins);
      const matchupVolatility = mean([homeMarginSd, awayMarginSd]);
      const volatilityExcess = leagueMarginSd > 0
        ? Math.max(0, Math.min(1, (matchupVolatility - leagueMarginSd) / leagueMarginSd)) : 0;
      const dominance15Pred = ratingPred * 0.85 + dominancePred * 0.15;

      // Common-opponent signal uses only opponents both teams faced before
      // this game. Venue effects are removed before comparing margins.
      const opponentMeans = hist => {
        const m = new Map();
        for (const r of hist) {
          if (!m.has(String(r.opponentId))) m.set(String(r.opponentId), []);
          const venue = r.location === "H" ? homeCourt : r.location === "A" ? -homeCourt : 0;
          m.get(String(r.opponentId)).push(Number(r.points) - Number(r.opponentPoints) - venue);
        }
        return new Map([...m].map(([id, values]) => [id, mean(values)]));
      };
      const hOpp = opponentMeans(hHist), aOpp = opponentMeans(aHist), sharedDiffs = [];
      for (const [id, margin] of hOpp) if (aOpp.has(id)) sharedDiffs.push(margin - aOpp.get(id));
      const commonOpponentPred = sharedDiffs.length
        ? mean(sharedDiffs) + hca : null;

      const experimental = {};
      for (const weight of [0.15, 0.30, 0.45]) {
        experimental[`dominanceBlend${Math.round(weight * 100)}`] =
          ratingPred * (1 - weight) + dominancePred * weight;
        if (commonOpponentPred !== null) {
          experimental[`commonOpponentBlend${Math.round(weight * 100)}`] =
            ratingPred * (1 - weight) + commonOpponentPred * weight;
        }
      }
      if (commonOpponentPred !== null) {
        experimental.dominanceCommonBlend15 =
          ratingPred * 0.70 + dominancePred * 0.15 + commonOpponentPred * 0.15;
        experimental.dominanceCommonBlend25 =
          ratingPred * 0.50 + dominancePred * 0.25 + commonOpponentPred * 0.25;
      }
      for (const threshold of [10, 20, 30]) {
        const rateDifference = repeatRates[threshold].home - repeatRates[threshold].away;
        for (const scale of [10, 20]) {
          experimental[`repeatedDominance${threshold}Scale${scale}`] =
            ratingPred + rateDifference * scale;
        }
      }
      for (const weight of [0.10, 0.20]) {
        experimental[`consistencyAdjusted${Math.round(weight * 100)}`] =
          dominance15Pred * (1 - weight * volatilityExcess);
      }

      const prediction = {
        date, eventId: String(h.sourceEventId), homeTeam: h.team, awayTeam: a.team,
        neutral: g.neutral, actualHomeMargin: actual,
        homeOpponentStrengthPercentile,
        awayOpponentStrengthPercentile,
        homeAdjustedMarginStdDev: Number(homeMarginSd.toFixed(3)),
        awayAdjustedMarginStdDev: Number(awayMarginSd.toFixed(3)),
        leagueAdjustedMarginStdDev: Number(leagueMarginSd.toFixed(3)),
        homeRepeatedDominanceRates: Object.fromEntries(Object.entries(repeatRates).map(([k,v]) => [k, Number(v.home.toFixed(4))])),
        awayRepeatedDominanceRates: Object.fromEntries(Object.entries(repeatRates).map(([k,v]) => [k, Number(v.away.toFixed(4))])),
        ratingPredictedHomeMargin: Number(ratingPred.toFixed(2)),
        baselinePredictedHomeMargin: Number(baselinePred.toFixed(2)),
        dominancePredictedHomeMargin: Number(dominancePred.toFixed(2)),
        commonOpponentPredictedHomeMargin: commonOpponentPred === null ? null : Number(commonOpponentPred.toFixed(2)),
        sharedPriorOpponents: sharedDiffs.length,
        ratingError: Number((ratingPred - actual).toFixed(2)),
        baselineError: Number((baselinePred - actual).toFixed(2)),
        ratingCorrect: (ratingPred === 0 ? 0 : Math.sign(ratingPred)) === (actual === 0 ? 0 : Math.sign(actual)),
        baselineCorrect: (baselinePred === 0 ? 0 : Math.sign(baselinePred)) === (actual === 0 ? 0 : Math.sign(actual)),
        priorHomeGames: hEff, priorAwayGames: aEff
      };
      for (const [key, value] of Object.entries(experimental)) prediction[`${key}PredictedHomeMargin`] = Number(value.toFixed(2));
      predictions.push(prediction);
    }
  }
  const mae = key => mean(predictions.map(p => Math.abs(p[key])));
  const rmse = key => Math.sqrt(mean(predictions.map(p => p[key] ** 2)) || 0);
  const accuracy = key => predictions.length ? predictions.filter(p => p[key]).length / predictions.length : null;
  const experimentKeys = [
    "dominanceBlend15", "dominanceBlend30", "dominanceBlend45",
    "commonOpponentBlend15", "commonOpponentBlend30", "commonOpponentBlend45",
    "dominanceCommonBlend15", "dominanceCommonBlend25",
    "repeatedDominance10Scale10", "repeatedDominance10Scale20",
    "repeatedDominance20Scale10", "repeatedDominance20Scale20",
    "repeatedDominance30Scale10", "repeatedDominance30Scale20",
    "consistencyAdjusted10", "consistencyAdjusted20"
  ];
  const experimentalPerformance = {};
  for (const key of experimentKeys) {
    const usable = predictions.filter(p => Number.isFinite(p[`${key}PredictedHomeMargin`]));
    const errors = usable.map(p => p[`${key}PredictedHomeMargin`] - p.actualHomeMargin);
    experimentalPerformance[key] = {
      games: usable.length,
      meanAbsoluteError: Number((mean(errors.map(Math.abs)) ?? 0).toFixed(3)),
      rootMeanSquaredError: Number(Math.sqrt(mean(errors.map(x => x * x)) || 0).toFixed(3)),
      winnerAccuracy: Number((usable.length ? usable.filter(p =>
        Math.sign(p[`${key}PredictedHomeMargin`]) === Math.sign(p.actualHomeMargin)
      ).length / usable.length * 100 : 0).toFixed(2))
    };
  }
  // Stability diagnostics compare the 15% dominance blend with the
  // original rating model on identical game subsets by calendar month and site.
  const summarizeSubset = (subset, key) => {
    const usable = subset.filter(p => Number.isFinite(p[key]) && Number.isFinite(p.ratingPredictedHomeMargin));
    const errors = usable.map(p => p[key] - p.actualHomeMargin);
    const ratingErrors = usable.map(p => p.ratingPredictedHomeMargin - p.actualHomeMargin);
    const wins = (field) => usable.length ? usable.filter(p =>
      Math.sign(p[field]) === Math.sign(p.actualHomeMargin)
    ).length / usable.length * 100 : null;
    return {
      games: usable.length,
      candidateMAE: Number((mean(errors.map(Math.abs)) ?? 0).toFixed(3)),
      ratingMAE: Number((mean(ratingErrors.map(Math.abs)) ?? 0).toFixed(3)),
      candidateRMSE: Number(Math.sqrt(mean(errors.map(x => x*x)) || 0).toFixed(3)),
      ratingRMSE: Number(Math.sqrt(mean(ratingErrors.map(x => x*x)) || 0).toFixed(3)),
      candidateWinnerAccuracy: Number((wins(key) ?? 0).toFixed(2)),
      ratingWinnerAccuracy: Number((wins("ratingPredictedHomeMargin") ?? 0).toFixed(2))
    };
  };
  const stabilityGroups = {};
  for (const p of predictions) {
    const month = p.date.slice(0, 7);
    const site = p.neutral ? "neutral" : "home-court";
    for (const [group, label] of [[ "month", month ], [ "site", site ]]) {
      const id = group + ":" + label;
      if (!stabilityGroups[id]) stabilityGroups[id] = [];
      stabilityGroups[id].push(p);
    }
  }
  const dominance15Stability = Object.fromEntries(Object.entries(stabilityGroups).map(([id, subset]) =>
    [id, summarizeSubset(subset, "dominanceBlend15PredictedHomeMargin")]
  ));

  // Opponent-strength diagnostics use each opponent's pregame rating percentile.
  // Each game is viewed from both teams' perspectives; no future results enter the tiers.
  const strengthPerspectives = [];
  for (const p of predictions) {
    strengthPerspectives.push({
      opponentStrengthPercentile: p.homeOpponentStrengthPercentile,
      candidate: p.dominanceBlend15PredictedHomeMargin,
      rating: p.ratingPredictedHomeMargin,
      actual: p.actualHomeMargin
    });
    strengthPerspectives.push({
      opponentStrengthPercentile: p.awayOpponentStrengthPercentile,
      candidate: -p.dominanceBlend15PredictedHomeMargin,
      rating: -p.ratingPredictedHomeMargin,
      actual: -p.actualHomeMargin
    });
  }
  const strengthTier = percentile => percentile >= 0.75 ? "strong"
    : percentile <= 0.25 ? "weaker" : "middle";
  const opponentStrengthGroups = {};
  for (const row of strengthPerspectives) {
    if (!Number.isFinite(row.opponentStrengthPercentile)) continue;
    const tier = strengthTier(row.opponentStrengthPercentile);
    if (!opponentStrengthGroups[tier]) opponentStrengthGroups[tier] = [];
    opponentStrengthGroups[tier].push({
      dominanceBlend15PredictedHomeMargin: row.candidate,
      ratingPredictedHomeMargin: row.rating,
      actualHomeMargin: row.actual
    });
  }
  const dominance15ByOpponentStrength = Object.fromEntries(
    ["strong", "middle", "weaker"].map(tier => [
      tier, summarizeSubset(opponentStrengthGroups[tier] || [], "dominanceBlend15PredictedHomeMargin")
    ])
  );

  // Retrospective game-dominance bands show how both models handle large margins.
  // These bands are outcome descriptions only, never pregame inputs.
  const dominationBands = {};
  for (const [label, test] of [
    ["close_0_9", p => Math.abs(p.actualHomeMargin) < 10],
    ["margin_10_19", p => Math.abs(p.actualHomeMargin) >= 10 && Math.abs(p.actualHomeMargin) < 20],
    ["margin_20_29", p => Math.abs(p.actualHomeMargin) >= 20 && Math.abs(p.actualHomeMargin) < 30],
    ["domination_30_plus", p => Math.abs(p.actualHomeMargin) >= 30]
  ]) {
    dominationBands[label] = summarizeSubset(predictions.filter(test), "dominanceBlend15PredictedHomeMargin");
  }

  const report = {
    model: "CBB Walk-Forward Backtest",
    version: "1.0.0",
    seasonEndingYear: season,
    generatedAt: new Date().toISOString(),
    methodology: {
      validation: "Strict chronological walk-forward; each game is predicted using only games dated before its date.",
      minimumPriorEfficiencyGamesPerTeam: minPriorGames,
      homeCourtPoints: homeCourt,
      neutralSiteHomeCourtPoints: 0,
      ratingPrediction: "Pregame adjusted-net-efficiency difference multiplied by prior-season-to-date average possessions, plus home-court adjustment.",
      baseline: "Pregame average scoring-margin difference, shrunk by games played, plus the same home-court adjustment.",
      note: "Descriptive retrospective validation, not a guarantee of future accuracy."
    },
    coverage: {
      eligibleTeamGameRows: eligible.length,
      uniqueEvents: events.size,
      matchedGames: games.length,
      evaluatedGames: predictions.length,
      skipped
    },
    performance: {
      ratingMeanAbsoluteError: Number(mae("ratingError")?.toFixed(3) ?? null),
      baselineMeanAbsoluteError: Number(mae("baselineError")?.toFixed(3) ?? null),
      ratingRootMeanSquaredError: Number(rmse("ratingError").toFixed(3)),
      baselineRootMeanSquaredError: Number(rmse("baselineError").toFixed(3)),
      ratingWinnerAccuracy: Number((accuracy("ratingCorrect") * 100).toFixed(2)),
      baselineWinnerAccuracy: Number((accuracy("baselineCorrect") * 100).toFixed(2))
    },
    experimentalFeaturePerformance: {
      methodology: "Experimental signals use only prior games. Dominance margins are opponent-strength adjusted using pregame ratings and venue-neutralized. Common-opponent margins compare only opponents both teams faced before the target game. Fixed blends are reported without tuning on the test season.",
      sharedPriorOpponentGames: predictions.filter(p => p.sharedPriorOpponents > 0).length,
      meanSharedPriorOpponents: Number((mean(predictions.map(p => p.sharedPriorOpponents)) || 0).toFixed(2)),
      candidates: experimentalPerformance,
      dominanceBlend15Stability: dominance15Stability,
      dominanceBlend15ByOpponentStrength: {
        methodology: "Opponent tiers are based on each opponent's pregame adjusted-net-efficiency percentile among teams rated before that game. Each game is evaluated from both teams' perspectives.",
        tiers: dominance15ByOpponentStrength
      },
      dominanceBlend15ByActualMargin: {
        methodology: "Retrospective absolute final-margin bands; descriptive only and never used as pregame inputs.",
        bands: dominationBands
      }
    },
    predictions
  };
  const out = path.join(dir, `cbb-backtest-${season}.json`);
  const tmp = out + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(report, null, 2));
  await fs.rename(tmp, out);
  console.log(JSON.stringify({ output: out, coverage: report.coverage, performance: report.performance }, null, 2));
}
main().catch(err => { console.error("Backtest failed:", err.stack || err.message); process.exitCode = 1; });
