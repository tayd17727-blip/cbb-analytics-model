# CBB Data Collector v1.0

Node.js 18+ collector for NCAA Division I men's college basketball season data.

## What it collects

1. Season-specific Division I membership from ESPN standings.
2. Daily scoreboard events, discovered one date at a time.
3. Completed game results: teams, date, home/away/neutral site, final scores, winner and scoring margin.
4. Team box-score statistics when ESPN supplies them.
5. Two team-game rows per completed game, formatted for the CBB Team Rating Engine v1.0.
6. Coverage metadata, missing box-score IDs, and failed request details.

The collector retains game outcomes even if a box score is incomplete. Missing statistics remain `null`; they are never fabricated.

## Run

Requires Node.js 18 or newer. No npm packages are needed.

```bash
node cbb-data-collector.js --season 2027 --through 2027-01-01
```

Backfill a date range:

```bash
node cbb-data-collector.js --season 2027 --from 2026-11-01 --through 2027-01-01
```

Refresh cached requests:

```bash
node cbb-data-collector.js --season 2027 --from 2026-11-01 --through 2027-01-01 --refresh
```

Choose output folder or concurrency:

```bash
node cbb-data-collector.js --season 2027 --through 2027-01-01 --out ./data/cbb --concurrency 3
```

The season argument is the ending year: the 2026–27 season is `2027`.

## Output files

- `division1-teams-2027.json` — season-specific Division I membership and team IDs.
- `game-outcomes-2027.json` — one record per completed game, including actual outcomes.
- `games-for-engine-2027.json` — two rows per game in the v1.0 rating engine input format.
- `collector-report-2027.json` — collection counts, failures, and coverage warnings.
- `cache/2027/` — cached daily scoreboards and per-game summaries.

## Connect to the rating engine

```js
const fs = require("node:fs");
const { calculateTeamRatings } = require("./cbb-rating-engine");

const games = JSON.parse(
  fs.readFileSync("./cbb-data/games-for-engine-2027.json", "utf8")
);
const ratings = calculateTeamRatings(games);

fs.writeFileSync(
  "./cbb-data/team-ratings-2027.json",
  JSON.stringify(ratings, null, 2)
);
```

Note: v1.0 of the rating engine currently rates every team present in the input rows. The collector separately outputs the season's Division I membership so the next integration update can restrict published rankings to confirmed Division I programs while retaining lower-division opponents as schedule context.

## Data source and limitations

The collector uses ESPN public endpoints:
- Scoreboard: `/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard`
- Game summary: `/apis/site/v2/sports/basketball/mens-college-basketball/summary`
- Standings: `/apis/v2/sports/basketball/mens-college-basketball/standings`

These endpoints are not a guaranteed public API. Their structure, availability, rate limits, and usage terms may change. The collector caches responses, retries transient failures, uses a bounded request pool, and records source IDs and coverage warnings.

This is an unofficial analytics project and is not affiliated with ESPN or the NCAA. Respect source terms and attribution requirements.

## v1.0 scope

Included:
- Historical completed scores and margins.
- Season team membership.
- Box-score ingestion where available.
- Missing-data handling.
- Retry, cache, deduplication, and audit report.

Not yet included:
- Live in-progress game polling.
- Player availability and injury feeds.
- Automated conference-strength labels.
- Scheduled daily execution (deploy through a scheduler after local validation).
- A full player-level historical database.


## Connect collector to the rating engine (v1.1 integration)

Place `cbb-rating-engine.js` and `cbb-integrate.js` beside `cbb-data-collector.js`, or copy them into the same project folder.

After collection, run:

```bash
node cbb-integrate.js --season 2027 --data ./cbb-data
```

This creates:
- `cbb-team-ratings-2027.json` — published Division I ratings.
- `cbb-integration-report-2027.json` — coverage, exclusions, and rating policy.

**Important classification rule:** only games where both teams are confirmed Division I members feed the main Division I ratings. Lower-division opponents remain in the completed-game archive and integration report as schedule context. The system does not pretend that a lower-division opponent can be accurately rated from one game.
