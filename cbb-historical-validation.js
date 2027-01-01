"use strict";
const fs=require("node:fs/promises");
const path=require("node:path");
const dir=path.resolve(process.argv[2]||"./cbb-data");
const seasons=process.argv.slice(3).map(Number).filter(Number.isFinite);
const mean=a=>a.length?a.reduce((s,x)=>s+x,0)/a.length:null;
const round=x=>Number.isFinite(x)?Number(x.toFixed(2)):null;
async function read(p){return JSON.parse(await fs.readFile(path.join(dir,p),"utf8"));}
function summarizeMargins(rows){
 const margins=rows.map(x=>x.margin);
 return {games:rows.length,avgMargin:round(mean(margins)),wins10:margins.filter(x=>x>=10).length,wins20:margins.filter(x=>x>=20).length,wins30:margins.filter(x=>x>=30).length,losses20:margins.filter(x=>x<=-20).length};
}
async function main(){
 const reports=[];
 for(const season of seasons){
  const [outcomes,backtest,ratings,teams]=await Promise.all([
   read(`game-outcomes-${season}.json`),read(`cbb-backtest-${season}.json`),
   read(`cbb-team-ratings-${season}.json`),read(`division1-teams-${season}.json`)
  ]);
  const membership=new Set((teams.teams||[]).map(t=>String(t.id)));
  const games=(outcomes.games||[]).filter(g=>membership.has(String(g.homeTeamId))&&membership.has(String(g.awayTeamId))&&Number.isFinite(g.homeScore)&&Number.isFinite(g.awayScore));
  const ratingRows=ratings.ratings||[];
  const ratingByName=new Map(ratingRows.map(r=>[r.team,r]));
  const sortedStrength=[...ratingRows].filter(r=>Number.isFinite(r.adjustedNetEfficiency)).sort((a,b)=>b.adjustedNetEfficiency-a.adjustedNetEfficiency);
  const strengthRank=new Map(sortedStrength.map((r,i)=>[r.team,i]));
  const strengthN=sortedStrength.length;
  const strengthBand=name=>{
   const rank=strengthRank.get(name);
   if(rank===undefined||!strengthN)return "unrated";
   const q=rank/strengthN;
   return q<.25?"strong":q>=.75?"weaker":"middle";
  };
  const by=new Map(), byLocation=new Map(), vsStrength=new Map(), common=new Map();
  function addTeam(id,name,opponentId,opponentName,margin,location){
   id=String(id);opponentId=String(opponentId);
   if(!by.has(id))by.set(id,{teamId:id,team:name,margins:[]});
   by.get(id).margins.push(margin);
   if(!byLocation.has(id))byLocation.set(id,{home:[],away:[],neutral:[]});
   byLocation.get(id)[location].push({margin});
   const band=strengthBand(opponentName);
   if(!vsStrength.has(id))vsStrength.set(id,{team:name,strong:[],middle:[],weaker:[],unrated:[]});
   vsStrength.get(id)[band].push({margin});
   if(!common.has(id))common.set(id,new Map());
   common.get(id).set(opponentId,{opponent:opponentName,margin});
  }
  for(const g of games){
   const margin=g.homeScore-g.awayScore;
   const location=g.neutralSite?"neutral":"home";
   addTeam(g.homeTeamId,g.homeTeam,g.awayTeamId,g.awayTeam,margin,location);
   addTeam(g.awayTeamId,g.awayTeam,g.homeTeamId,g.homeTeam,-margin,g.neutralSite?"neutral":"away");
  }
  const teamDominance=[...by.values()].map(t=>{
   const m=t.margins;
   const sorted=[...m].sort((a,b)=>a-b);
   return {team:t.team,games:m.length,avgMargin:round(mean(m)),medianMargin:round(sorted[Math.floor(m.length/2)]),wins10:m.filter(x=>x>=10).length,wins20:m.filter(x=>x>=20).length,wins30:m.filter(x=>x>=30).length,losses20:m.filter(x=>x<=-20).length};
  }).sort((a,b)=>b.avgMargin-a.avgMargin);
  const locationSummary=[...byLocation.entries()].map(([id,v])=>({team:by.get(id).team,home:summarizeMargins(v.home),away:summarizeMargins(v.away),neutral:summarizeMargins(v.neutral)}));
  const opponentStrengthSummary=[...vsStrength.values()].map(t=>({
   team:t.team,
   strong:summarizeMargins(t.strong),
   middle:summarizeMargins(t.middle),
   weaker:summarizeMargins(t.weaker),
   unrated:summarizeMargins(t.unrated)
  }));
  const strongScheduleLeaders=opponentStrengthSummary.filter(t=>t.strong.games>=3).sort((a,b)=>(b.strong.avgMargin??-999)-(a.strong.avgMargin??-999)).slice(0,20);
  const commonPairs=[];
  const ids=[...common.keys()];
  for(let i=0;i<ids.length;i++)for(let j=i+1;j<ids.length;j++){
   const a=common.get(ids[i]),b=common.get(ids[j]),shared=[];
   for(const [oppId,ar] of a)if(b.has(oppId))shared.push({opponent:ar.opponent,aMargin:ar.margin,bMargin:b.get(oppId).margin,difference:ar.margin-b.get(oppId).margin});
   if(shared.length>=3){
    const diff=mean(shared.map(x=>x.difference));
    commonPairs.push({teamA:by.get(ids[i]).team,teamB:by.get(ids[j]).team,sharedOpponents:shared.length,avgMarginA:round(mean(shared.map(x=>x.aMargin))),avgMarginB:round(mean(shared.map(x=>x.bMargin))),avgMarginDifferenceAminusB:round(diff),opponents:shared});
   }
  }
  commonPairs.sort((a,b)=>Math.abs(b.avgMarginDifferenceAminusB)-Math.abs(a.avgMarginDifferenceAminusB));
  const p=backtest.performance||{};
  const experimental=backtest.experimentalFeaturePerformance||{};
  const candidateKeys=Object.keys(experimental.candidates||{});
  const experimentalSameSample={};
  for(const key of candidateKeys){
   const predKey=key+"PredictedHomeMargin";
   const usable=(backtest.predictions||[]).filter(x=>Number.isFinite(x[predKey])&&Number.isFinite(x.actualHomeMargin));
   const summarize=field=>{
    const errors=usable.map(x=>x[field]-x.actualHomeMargin);
    return {games:usable.length,meanAbsoluteError:round(mean(errors.map(Math.abs))),rootMeanSquaredError:round(Math.sqrt(mean(errors.map(e=>e*e))||0)),winnerAccuracy:round(usable.length?usable.filter(x=>Math.sign(x[field])===Math.sign(x.actualHomeMargin)).length/usable.length*100:0)};
   };
   experimentalSameSample[key]={candidate:summarize(predKey),ratingOnSameSample:summarize("ratingPredictedHomeMargin"),baselineOnSameSample:summarize("baselinePredictedHomeMargin")};
  }
  reports.push({
   seasonEndingYear:season,
   coverage:{divisionITeams:teams.teams?.length||0,completedD1Games:games.length,teamsWithResults:by.size,walkForward:backtest.coverage},
   seasonDominance:{averageTeamMargin:round(mean(teamDominance.map(t=>t.avgMargin))),medianTeamAvgMargin:round([...teamDominance].sort((a,b)=>a.avgMargin-b.avgMargin)[Math.floor(teamDominance.length/2)]?.avgMargin),top15:teamDominance.slice(0,15),most20PointWins:[...teamDominance].sort((a,b)=>b.wins20-a.wins20).slice(0,15),most30PointWins:[...teamDominance].sort((a,b)=>b.wins30-a.wins30).slice(0,15)},
   opponentAdjustedDominance:{ratingBasis:"Final full-season adjustedNetEfficiency quartiles; descriptive only and not used as pregame inputs.",strongOpponentTop20:strongScheduleLeaders,teamSummaries:opponentStrengthSummary},
   commonOpponentComparisons:{minimumSharedOpponents:3,top25LargestAverageMarginDifferences:commonPairs.slice(0,25),qualifyingPairs:commonPairs.length},
   locationSplits:locationSummary,
   walkForwardPerformance:p,
   experimentalFeaturePerformance:{...experimental,sameSampleComparisons:experimentalSameSample},
   modelMethodology:backtest.methodology
  });
 }
 const output={model:"CBB Historical Season Validation",generatedAt:new Date().toISOString(),seasons:reports,notes:[
  "All margins retain their full value; no blowout cap is applied.",
  "Opponent strength groups use final full-season ratings and are descriptive only; they must not be used as pregame predictors because that would introduce future information.",
  "Common-opponent comparisons are descriptive schedule comparisons, not independent game predictions.",
  "Prediction performance comes from strict chronological walk-forward backtests. Test any new feature using only information available before each game.",
  "Compare seasons only after checking game coverage and box-score completeness."
 ]};
 await fs.writeFile(path.join(dir,"cbb-historical-validation.json"),JSON.stringify(output,null,2));
 console.log(JSON.stringify(reports.map(r=>({season:r.seasonEndingYear,games:r.coverage.completedD1Games,teams:r.coverage.teamsWithResults,commonOpponentPairs:r.commonOpponentComparisons.qualifyingPairs,strongOpponentSamples:r.opponentAdjustedDominance.strongOpponentTop20.length,walkForward:r.walkForwardPerformance})),null,2));
}
main().catch(e=>{console.error(e.stack||e.message);process.exitCode=1;});
