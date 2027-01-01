"use strict";
const fs=require("node:fs/promises");
const path=require("node:path");
const dir=path.resolve(process.argv[2]||"./cbb-data");
const seasons=(process.argv.slice(3).map(Number).filter(Number.isFinite));
const mean=a=>a.length?a.reduce((s,x)=>s+x,0)/a.length:null;
const pct=(n,d)=>d?Number((100*n/d).toFixed(2)):null;
async function read(p){return JSON.parse(await fs.readFile(path.join(dir,p),"utf8"));}
async function main(){
 const reports=[];
 for(const season of seasons){
  const [outcomes,backtest,ratings,teams]=await Promise.all([
   read(`game-outcomes-${season}.json`),read(`cbb-backtest-${season}.json`),
   read(`cbb-team-ratings-${season}.json`),read(`division1-teams-${season}.json`)
  ]);
  const membership=new Set((teams.teams||[]).map(t=>String(t.id)));
  const games=(outcomes.games||[]).filter(g=>membership.has(String(g.homeTeamId))&&membership.has(String(g.awayTeamId))&&Number.isFinite(g.homeScore)&&Number.isFinite(g.awayScore));
  const by=new Map();
  for(const g of games){
   const margin=g.homeScore-g.awayScore;
   for(const [id,name,m] of [[g.homeTeamId,g.homeTeam,margin],[g.awayTeamId,g.awayTeam,-margin]]){
    if(!by.has(String(id)))by.set(String(id),{teamId:String(id),team:name,margins:[]});
    by.get(String(id)).margins.push(m);
   }
  }
  const teamDominance=[...by.values()].map(t=>{
   const m=t.margins;
   return {team:t.team,games:m.length,avgMargin:Number(mean(m).toFixed(2)),medianMargin:Number([...m].sort((a,b)=>a-b)[Math.floor(m.length/2)].toFixed(2)),wins10:m.filter(x=>x>=10).length,wins20:m.filter(x=>x>=20).length,wins30:m.filter(x=>x>=30).length,losses20:m.filter(x=>x<=-20).length};
  }).sort((a,b)=>b.avgMargin-a.avgMargin);
  const p=backtest.performance||{};
  reports.push({
   seasonEndingYear:season,
   coverage:{divisionITeams:teams.teams?.length||0,completedD1Games:games.length,teamsWithResults:by.size,walkForward:backtest.coverage},
   seasonDominance:{averageTeamMargin:Number(mean(teamDominance.map(t=>t.avgMargin)).toFixed(3)),medianTeamAvgMargin:Number([...teamDominance].sort((a,b)=>a.avgMargin-b.avgMargin)[Math.floor(teamDominance.length/2)]?.avgMargin??0),top15:teamDominance.slice(0,15),most20PointWins:[...teamDominance].sort((a,b)=>b.wins20-a.wins20).slice(0,15),most30PointWins:[...teamDominance].sort((a,b)=>b.wins30-a.wins30).slice(0,15)},
   walkForwardPerformance:p,
   modelMethodology:backtest.methodology
  });
 }
 const output={model:"CBB Historical Season Validation",generatedAt:new Date().toISOString(),seasons:reports,notes:["All margins retain their full value; no blowout cap is applied.","Season dominance tables are descriptive. Prediction performance comes from chronological walk-forward backtests.","Compare seasons only after checking game coverage and box-score completeness."]};
 await fs.writeFile(path.join(dir,"cbb-historical-validation.json"),JSON.stringify(output,null,2));
 console.log(JSON.stringify(reports.map(r=>({season:r.seasonEndingYear,games:r.coverage.completedD1Games,teams:r.coverage.teamsWithResults,walkForward:r.walkForwardPerformance})),null,2));
}
main().catch(e=>{console.error(e.stack||e.message);process.exitCode=1;});
