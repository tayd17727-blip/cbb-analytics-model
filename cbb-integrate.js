/**
 * CBB Model Integration v1.1
 * Joins collector outputs to the Team Rating Engine.
 *
 * Policy:
 * - All completed games remain in game-outcomes.json for historical outcome analysis.
 * - Main Division I ratings use only games where BOTH teams are confirmed D-I members.
 * - Lower-division opponents remain in the outcome archive and are counted in coverage
 *   summaries, but are not assigned a D-I quality rating from a one-game sample.
 *
 * Usage:
 *   node cbb-integrate.js --season 2027 --data ./cbb-data
 */
"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { calculateTeamRatings } = require("./cbb-rating-engine");

function parseArgs(argv) {
  const a = {};
  for (let i=0;i<argv.length;i++) {
    if (!argv[i].startsWith("--")) continue;
    const k=argv[i].slice(2);
    a[k]=argv[i+1] && !argv[i+1].startsWith("--") ? argv[++i] : true;
  }
  return a;
}
async function read(file) {
  return JSON.parse(await fs.readFile(file,"utf8"));
}
async function write(file,data) {
  const tmp=file+".tmp";
  await fs.writeFile(tmp,JSON.stringify(data,null,2));
  await fs.rename(tmp,file);
}
async function main() {
  const a=parseArgs(process.argv.slice(2));
  const season=Number(a.season||2027);
  const dir=path.resolve(String(a.data||"./cbb-data"));
  const teamsFile=path.join(dir,`division1-teams-${season}.json`);
  const outcomesFile=path.join(dir,`game-outcomes-${season}.json`);
  const engineFile=path.join(dir,`games-for-engine-${season}.json`);

  const [teamDoc,outcomeDoc,engineRows]=await Promise.all([
    read(teamsFile),read(outcomesFile),read(engineFile)
  ]);
  const d1Teams=teamDoc.teams||[];
  if(!d1Teams.length) throw new Error("No confirmed Division I team IDs found; refusing to publish rankings.");
  const d1Ids=new Set(d1Teams.map(t=>String(t.id)));
  const allRows=Array.isArray(engineRows)?engineRows:[];
  const eligibleRows=allRows.filter(r=>d1Ids.has(String(r.teamId))&&d1Ids.has(String(r.opponentId)));
  const lowerDivisionRows=allRows.filter(r=>d1Ids.has(String(r.teamId))&&!d1Ids.has(String(r.opponentId)));

  if(!eligibleRows.length) throw new Error("No Division I-vs-Division I box-score rows available. Existing ratings were not replaced.");

  const report=calculateTeamRatings(eligibleRows);
  const ratings=report.ratings.filter(r=>d1Ids.has(String(
    d1Teams.find(t=>t.name===r.team)?.id || ""
  )));
  // Team names are not guaranteed unique or identical across endpoints. Rebuild the
  // published set from ID-bearing eligible rows, using the engine's returned names.
  const eligibleNames=new Set(eligibleRows.map(r=>r.team));
  const published=report.ratings.filter(r=>eligibleNames.has(r.team));
  published.forEach((r,i)=>{r.rank=i+1;});

  const outcomeGames=outcomeDoc.games||[];
  const lowerOpponents=[...new Map(lowerDivisionRows.map(r=>[
    String(r.opponentId),{id:String(r.opponentId),name:r.opponent}
  ])).values()];
  const meta={
    model:"CBB Model",
    version:"1.1.0",
    seasonEndingYear:season,
    generatedAt:new Date().toISOString(),
    divisionITeamsInMembershipFile:d1Teams.length,
    completedOutcomesArchived:outcomeGames.length,
    teamGameRowsCollected:allRows.length,
    divisionIvsDivisionIGameRowsUsed:eligibleRows.length,
    lowerDivisionOpponentRowsRetainedAsContext:lowerDivisionRows.length,
    lowerDivisionOpponents:lowerOpponents,
    ratedDivisionITeams:published.length,
    ratingPolicy:"Only confirmed D-I vs D-I games feed the main D-I ratings. All completed outcomes remain archived.",
    limitations:[
      "Teams without qualifying box-score data will not receive a rating.",
      "Lower-division opponents are retained in the outcome archive but excluded from D-I strength calculations.",
      "Player availability and injury data are not yet integrated."
    ]
  };
  const output={
    ...report,
    version:"1.1.0",
    teamsRated:published.length,
    ratings:published,
    integration:meta
  };
  await write(path.join(dir,`cbb-team-ratings-${season}.json`),output);
  await write(path.join(dir,`cbb-integration-report-${season}.json`),meta);
  console.log(`Integrated ${eligibleRows.length} D-I team-game rows.`);
  console.log(`Published ${published.length} Division I team ratings.`);
  console.log(`Archived outcomes: ${outcomeGames.length}.`);
  console.log(`Lower-division opponent rows retained as context: ${lowerDivisionRows.length}.`);
}
main().catch(e=>{console.error("Integration failed:",e.message);process.exitCode=1;});
