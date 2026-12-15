import assert from 'node:assert/strict';
import test from 'node:test';
import { TRAVEL_DESTINATIONS, localizeTravelDestinations } from '../lib/travel/destinations';
import { FREE_STUDY_SPOTS, freeSpotWordIds, canStudyCard, checkStudySpot, applyMembershipStudyScope } from '../lib/study-membership';

test('Ishigaki spots retain requested islet and their free rights',()=>{
 const japan=TRAVEL_DESTINATIONS.find(d=>d.id==='japan')!;
 const city=japan.cities.find(c=>c.id==='ishigaki')!;
 const kabira=city.spots.find(s=>s.id==='kabira-bay')!;
 const cape=city.spots.find(s=>s.id==='hirakubozaki')!;
 assert.deepEqual(kabira.wordIds,['glass-bottom-boat','beach','sea','coral','tropical-fish','sea-turtle','islet','observation-deck']);
 assert.deepEqual(cape.wordIds,['lighthouse','cape','sea','cow','ranch','islet','sunset','starry-sky']);
 assert.equal(FREE_STUDY_SPOTS.includes(kabira.id),true);
 assert.equal(FREE_STUDY_SPOTS.includes(cape.id),false);
 const served=new Set(city.spots.flatMap(s=>[...s.wordIds]).filter(id=>id!=='islet'));
 served.add('island');
 const api=()=>localizeTravelDestinations('zh-Hant',served,FREE_STUDY_SPOTS,[japan]).flatMap(d=>d.cities).find(c=>c.id==='ishigaki')!;
 for(const id of [kabira.id,cape.id])assert.equal(api().spots.find(s=>s.id===id)!.open,false);
 served.add('islet');
 assert.equal(api().spots.find(s=>s.id===kabira.id)!.open,true);
 assert.equal(api().spots.find(s=>s.id===kabira.id)!.free,true);
 assert.equal(api().spots.find(s=>s.id===cape.id)!.open,true);
 assert.equal(api().spots.find(s=>s.id===cape.id)!.free,false);
});

test('dependencies-first opens the free spot together with the paid spot',()=>{
 const japan=TRAVEL_DESTINATIONS.find(d=>d.id==='japan')!;
 const city=japan.cities.find(c=>c.id==='ishigaki')!;
 const missing=new Set(['glass-bottom-boat','islet','palm-tree','cape','cow','ranch','starry-sky','coral','tropical-fish','ferry-terminal','kariyushi-shirt','shisa','snorkel','life-jacket']);
 const served=new Set(city.spots.flatMap(s=>[...s.wordIds]).filter(id=>!missing.has(id)));
 const api=()=>localizeTravelDestinations('zh-Hant',served,FREE_STUDY_SPOTS,[japan]).flatMap(d=>d.cities).find(c=>c.id==='ishigaki');
 assert.equal(api(),undefined);
 for(const id of ['coral','tropical-fish'])served.add(id);
 assert.equal(api(),undefined);
 for(const id of ['glass-bottom-boat','islet','palm-tree','cape','cow','ranch','starry-sky'])served.add(id);
 const listed=api()!;
 assert.equal(listed.spots.find(s=>s.id==='kabira-bay')!.open,true);
 assert.equal(listed.spots.find(s=>s.id==='kabira-bay')!.free,true);
 assert.equal(listed.spots.find(s=>s.id==='hirakubozaki')!.open,true);
 assert.equal(listed.spots.find(s=>s.id==='hirakubozaki')!.free,false);
});

test('v2 free and member access follows free spot words without freeing their paid category',()=>{
 const free={tier:'free',policy:'v2'} as const, member={tier:'lifetime',policy:'v2'} as const;
 assert.equal(checkStudySpot(free,'kabira-bay'),null);
 assert.equal(checkStudySpot(free,'hirakubozaki')?.status,402);
 assert.equal(checkStudySpot(member,'hirakubozaki'),null);
 assert.ok(freeSpotWordIds().includes('islet'));
 assert.ok(freeSpotWordIds().includes('island')); // still in the free Matsushima cruise
 assert.equal(canStudyCard(free,{source:'public',category:'nature-and-scenery',wordId:'islet'}),true);
 assert.equal(canStudyCard(free,{source:'public',category:'nature-and-scenery',wordId:'island'}),true);
 assert.equal(canStudyCard(free,{source:'public',category:'nature-and-scenery',wordId:'cape'}),false);
 assert.equal(canStudyCard(member,{source:'public',category:'nature-and-scenery',wordId:'cape'}),true);
 const scope=applyMembershipStudyScope({publicCategories:['nature-and-scenery'],wantsCustom:false,wantsCommunity:false,shouldFetchPublic:true},free);
 assert.deepEqual(scope.publicCategories,[]);
 assert.equal(scope.shouldFetchPublic,false);
 assert.ok(scope.reviewWordIds?.includes('islet'));
 assert.ok(scope.reviewWordIds?.includes('island'));
 assert.equal(scope.reviewWordIds?.includes('cape'),false);
});
