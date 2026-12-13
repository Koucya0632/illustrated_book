import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import postgres from "postgres";
import {ensureScopedSrsOwner,recordScopedOwnerResetIfAvailable} from "../lib/scoped-srs-owner";
import {requireScopedSrsGeneration} from "../lib/scoped-srs-generation";

const url=process.env.AU_TEST_DATABASE_URL;
test("public owner bootstrap and deferred deletion serialize with legacy rows",{skip:!url},async()=>{
  const address=new URL(url!);assert.ok(["127.0.0.1","localhost","[::1]"].includes(address.hostname));assert.equal(address.pathname,"/tuji_au_test");
  const db=postgres(url!,{max:1}),other=postgres(url!,{max:1}),observer=postgres(url!,{max:1}),schema=`owner_real_${process.pid}_${Date.now()}`;
  const user="00000000-0000-4000-8000-000000000071",busy="00000000-0000-4000-8000-000000000072",rollbackUser="00000000-0000-4000-8000-000000000073",unverified="00000000-0000-4000-8000-000000000074";
  const role=`owner_legacy_${process.pid}_${Date.now()}`;
  async function waiting(){for(let i=0;i<150;i++){if((await observer`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='transactionid' AND NOT granted) AS yes`)[0].yes)return;await new Promise(r=>setTimeout(r,10));}throw Error("expected concurrent transaction to wait");}
  try {
    await db.unsafe(`CREATE SCHEMA ${schema}`);await db.unsafe(`SET search_path TO ${schema}`);await other.unsafe(`SET search_path TO ${schema}`);
    await db`CREATE SCHEMA IF NOT EXISTS auth`;await db`CREATE TABLE IF NOT EXISTS auth.users(id uuid PRIMARY KEY)`;
    await db`INSERT INTO auth.users VALUES (${user}::uuid),(${busy}::uuid),(${rollbackUser}::uuid),(${unverified}::uuid) ON CONFLICT DO NOTHING`;
    await db`CREATE TABLE user_cards(user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,card_id bigint NOT NULL,value int DEFAULT 0,PRIMARY KEY(user_id,card_id))`;
    await db`CREATE TABLE user_words(user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,word_id text NOT NULL,target_language text NOT NULL,mastery int DEFAULT 0,PRIMARY KEY(user_id,word_id,target_language))`;
    let clearReady!:()=>void,releaseClear!:()=>void;
    const clearHeld=new Promise<void>(r=>{clearReady=r}),clearGate=new Promise<void>(r=>{releaseClear=r});
    const clearing=db.begin(async tx=>{await recordScopedOwnerResetIfAvailable(tx,user);clearReady();await clearGate;});
    await clearHeld;
    try {
      await assert.rejects(other.begin(async tx=>{await tx`SELECT id FROM auth.users WHERE id=${user}::uuid FOR UPDATE NOWAIT`;}), (error:any)=>error.code==='55P03');
    } finally {releaseClear();await clearing;}
    await db.unsafe(readFileSync(new URL("../docs/drafts/scoped-srs-owner/20261213_scoped_srs_install.sql",import.meta.url),"utf8"));
    await assert.rejects(db.begin(tx=>requireScopedSrsGeneration(tx)), /SRS generation unavailable/);
    await db.unsafe(readFileSync(new URL("../docs/drafts/scoped-srs-owner/20261214_authenticated_delete_fence.sql",import.meta.url),"utf8"));
    const authTriggers=await db`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='auth.users'::regclass AND NOT tgisinternal`;
    assert.equal(authTriggers[0].n,0,"candidate must not add auth.users triggers");
    await assert.rejects(ensureScopedSrsOwner(db,unverified,()=>true,async()=>false));
    assert.equal((await db`SELECT 1 FROM atlas_srs_owners WHERE user_id=${unverified}::uuid`).length,0);
    await db`ALTER TABLE user_cards DISABLE TRIGGER ALL`;
    try {
      await assert.rejects(db.begin(async tx=>requireScopedSrsGeneration(tx)));
      await assert.rejects(ensureScopedSrsOwner(db,unverified,()=>true));
    } finally { await db`ALTER TABLE user_cards ENABLE TRIGGER ALL`; }
    let ready!:()=>void,release!:()=>void;
    const held=new Promise<void>(r=>{ready=r}),gate=new Promise<void>(r=>{release=r});
    const wrapped=new Proxy(db,{get(target,key,receiver){
      if(key==="begin")return async (body:Parameters<typeof db.begin>[0])=>target.begin(async tx=>{
        const tagged=new Proxy(tx,{apply(inner,self,args){const strings=args[0] as TemplateStringsArray;
          if(strings?.join("?").includes("INSERT INTO atlas_srs_owners"))return (async()=>{ready();await gate;return Reflect.apply(inner,self,args);})();
          return Reflect.apply(inner,self,args);
        }});
        return (body as unknown as (tx:typeof tagged)=>unknown)(tagged);
      });
      return Reflect.get(target,key,receiver);
    }});
    const boot=ensureScopedSrsOwner(wrapped,user,()=>true);await held;
    const legacy=other`INSERT INTO user_cards(user_id,card_id) VALUES (${user}::uuid,1)`.then(x=>x);
    try {await waiting();} finally {release();}
    const owner=await boot;await legacy;
    assert.equal(Number((await db`SELECT count(*)::int AS n FROM atlas_srs_card_events WHERE owner_id=${owner}::uuid AND card_id=1`)[0].n),1);
    await db`INSERT INTO user_words(user_id,word_id,target_language) VALUES (${user}::uuid,'fork','en')`;
    assert.equal(Number((await db`SELECT count(*)::int AS n FROM atlas_srs_word_events WHERE owner_id=${owner}::uuid AND word_id='fork'`)[0].n),1);
    await assert.rejects(db`DELETE FROM atlas_srs_owners WHERE user_id=${user}::uuid`);
    await assert.rejects(db`DELETE FROM atlas_srs_card_events WHERE owner_id=${owner}::uuid`);
    let rowHeld!:()=>void,releaseRow!:()=>void;
    const locked=new Promise<void>(r=>{rowHeld=r}),rowGate=new Promise<void>(r=>{releaseRow=r});
    const writing=db.begin(async tx=>{await tx`SELECT 1 FROM user_cards WHERE user_id=${user}::uuid AND card_id=1 FOR UPDATE`;rowHeld();await rowGate;await tx`UPDATE user_cards SET value=1 WHERE user_id=${user}::uuid AND card_id=1`;});
    await locked;const deletion=other`DELETE FROM auth.users WHERE id=${user}::uuid`.then(x=>x);
    try {await waiting();} finally {releaseRow();}
    await writing;await deletion;
    assert.equal(Number((await db`SELECT count(*)::int AS n FROM atlas_srs_card_events WHERE owner_id=${owner}::uuid`)[0].n),0);
    assert.equal(Number((await db`SELECT count(*)::int AS n FROM atlas_srs_word_events WHERE owner_id=${owner}::uuid`)[0].n),0);
    await db`INSERT INTO user_cards(user_id,card_id) VALUES (${busy}::uuid,1),(${busy}::uuid,2)`;
    let busyReady!:()=>void,releaseBusy!:()=>void;
    const busyHeld=new Promise<void>(r=>{busyReady=r}),busyGate=new Promise<void>(r=>{releaseBusy=r});
    const old=other.begin(async tx=>{await tx`UPDATE user_cards SET value=1 WHERE user_id=${busy}::uuid AND card_id=2`;busyReady();await busyGate;await tx`UPDATE user_cards SET value=1 WHERE user_id=${busy}::uuid AND card_id=1`;});
    await busyHeld;
    try {await assert.rejects(ensureScopedSrsOwner(db,busy,()=>true),e=>(e as {code?:string}).code==="55P03");} finally {releaseBusy();}
    await old;
    const bootAfter=await ensureScopedSrsOwner(db,busy,()=>true);assert.ok(bootAfter);
    assert.deepEqual((await db`SELECT value FROM user_cards WHERE user_id=${busy}::uuid ORDER BY card_id`).map(r=>r.value),[1,1]);
    await db`UPDATE user_cards SET value=2 WHERE user_id=${busy}::uuid AND card_id=1`;
    assert.equal(Number((await db`SELECT count(*)::int AS n FROM atlas_srs_card_events WHERE owner_id=${bootAfter}::uuid AND card_id=1`)[0].n),1);
    await db.unsafe(`CREATE ROLE ${role} NOLOGIN`);await db.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await db.unsafe(`GRANT INSERT,SELECT,UPDATE,DELETE ON ${schema}.user_cards TO ${role}`);
    await other.unsafe(`SET ROLE ${role}`);await other`INSERT INTO user_cards(user_id,card_id) VALUES (${busy}::uuid,3)`;
    await assert.rejects(other`SELECT * FROM atlas_srs_card_events`);
    await assert.rejects(other`INSERT INTO atlas_srs_card_events(owner_id,card_id) VALUES (${bootAfter}::uuid,3)`);
    await other`RESET ROLE`;
    assert.equal(Number((await db`SELECT count(*)::int AS n FROM atlas_srs_card_events WHERE owner_id=${bootAfter}::uuid AND card_id=3`)[0].n),1);
    const rollbackOwner=await ensureScopedSrsOwner(db,rollbackUser,()=>true);
    await db`INSERT INTO user_cards(user_id,card_id) VALUES (${rollbackUser}::uuid,1),(${rollbackUser}::uuid,2)`;
    let firstReady!:()=>void,secondReady!:()=>void;
    const firstGate=new Promise<void>(resolve=>{firstReady=resolve}),secondGate=new Promise<void>(resolve=>{secondReady=resolve});
    const first=db.begin(async tx=>{await tx`SET LOCAL lock_timeout='3s'`;await tx`UPDATE user_cards SET value=4 WHERE user_id=${busy}::uuid AND card_id=1`;firstReady();await secondGate;await tx`UPDATE user_cards SET value=4 WHERE user_id=${rollbackUser}::uuid AND card_id=1`;});
    const second=other.begin(async tx=>{await tx`SET LOCAL lock_timeout='3s'`;await tx`UPDATE user_cards SET value=4 WHERE user_id=${rollbackUser}::uuid AND card_id=2`;secondReady();await firstGate;await tx`UPDATE user_cards SET value=4 WHERE user_id=${busy}::uuid AND card_id=2`;});
    await Promise.all([first,second]);
    await db.unsafe(`CREATE FUNCTION fail_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic cleanup failure';END $$`);
    await db`CREATE TRIGGER fail_cleanup BEFORE DELETE ON atlas_srs_card_events FOR EACH ROW EXECUTE FUNCTION fail_cleanup()`;
    await assert.rejects(db`DELETE FROM auth.users WHERE id=${rollbackUser}::uuid`);
    assert.equal((await db`SELECT 1 FROM auth.users WHERE id=${rollbackUser}::uuid`).length,1);
    assert.equal(Number((await db`SELECT count(*)::int AS n FROM atlas_srs_card_events WHERE owner_id=${rollbackOwner}::uuid`)[0].n),4);
    await db`DROP TRIGGER fail_cleanup ON atlas_srs_card_events`;
    await db`DELETE FROM auth.users WHERE id=${rollbackUser}::uuid`;
    assert.equal(Number((await db`SELECT count(*)::int AS n FROM atlas_srs_card_events WHERE owner_id=${rollbackOwner}::uuid`)[0].n),0);
  } finally {
    await other`RESET ROLE`.catch(()=>{});
    await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.unsafe(`DROP ROLE IF EXISTS ${role}`);
    await db`DELETE FROM auth.users WHERE id IN (${user}::uuid,${busy}::uuid,${rollbackUser}::uuid,${unverified}::uuid)`;
    await db.end();await other.end();await observer.end();
  }
});
