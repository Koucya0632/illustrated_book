import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { migrateCreditSchema } from "../lib/credits/schema";
import { createCreditWallet } from "../lib/credits/wallet";
import { createCreditStore } from "../lib/credits/store";
import { lockScopedEntitlements } from "../lib/scoped-entitlement-lock";

const url=process.env.SCOPED_CREDITS_TEST_DATABASE_URL;
test("real credit purchase and refund serialize with scoped entitlement locks",{skip:!url},async()=>{
  const parsed=new URL(url!);assert.ok(["127.0.0.1","localhost","[::1]"].includes(parsed.hostname));assert.equal(parsed.pathname,"/tuji_scoped_credits_test");
  const sql=postgres(url!,{max:8,onnotice:()=>{}}),subject=randomUUID(),other=randomUUID();
  const now=new Date("2026-10-05T00:00:00Z"),wallet=createCreditWallet(sql,()=>now),store=createCreditStore(sql,()=>now);
  async function waitForDbWait(){for(let i=0;i<150;i++){if((await sql`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='transactionid' AND NOT granted) AS waiting`)[0].waiting)return;await new Promise(r=>setTimeout(r,10));}throw Error("expected database lock wait");}
  try {
    await sql`CREATE SCHEMA IF NOT EXISTS auth`;
    await sql`CREATE TABLE auth.users(id uuid PRIMARY KEY)`;
    await sql`CREATE TABLE user_entitlements(user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,tier text,expires_at timestamptz)`;
    await sql`CREATE TABLE user_entitlement_grants(user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,expires_at timestamptz,revoked_at timestamptz)`;
    await sql`CREATE TABLE user_lifetime_entitlements(id bigserial PRIMARY KEY,user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,source text,reason text,original_transaction_id text,product_id text,revoked_at timestamptz)`;
    await sql`CREATE TABLE study_logs(user_id uuid NOT NULL,created_at timestamptz NOT NULL)`;
    await migrateCreditSchema(sql);
    await sql`INSERT INTO auth.users VALUES (${subject}::uuid),(${other}::uuid)`;
    await sql`INSERT INTO credit_accounts(user_id,environment) VALUES (${subject}::uuid,'sandbox'),(${other}::uuid,'sandbox')`;
    await sql`INSERT INTO credit_user_policies(user_id,environment,billing_mode) VALUES (${subject}::uuid,'sandbox','credits'),(${other}::uuid,'sandbox','credits')`;
    const account={userId:subject,environment:"sandbox" as const};
    const purchase={userId:subject,environment:"sandbox" as const,transactionId:"998877665544",productId:"app.tuji.credits.1000" as const,quantity:1,kind:"purchase" as const,refundFraction:0,signedAt:now.getTime()};
    let ready!:()=>void,release!:()=>void;
    const held=new Promise<void>(r=>{ready=r}),gate=new Promise<void>(r=>{release=r});
    const scoped=sql.begin(async tx=>{await lockScopedEntitlements(tx,subject);ready();await gate;});
    await held;
    const purchasePending=store.apply(purchase);
    try {await waitForDbWait();} finally {release();}
    await scoped;assert.equal((await purchasePending).status,"credited");
    let walletReady!:()=>void,walletRelease!:()=>void;
    const walletHeld=new Promise<void>(r=>{walletReady=r}),walletGate=new Promise<void>(r=>{walletRelease=r});
    const existingWallet=wallet.transact(account,async()=>{walletReady();await walletGate;});
    await walletHeld;
    try {await assert.rejects(sql.begin(async tx=>lockScopedEntitlements(tx,subject)),(e:unknown)=>(e as {code?:string}).code==="55P03");}
    finally {walletRelease();await existingWallet;}
    let refundReady!:()=>void,refundRelease!:()=>void;
    const refundHeld=new Promise<void>(r=>{refundReady=r}),refundGate=new Promise<void>(r=>{refundRelease=r});
    const refundLock=sql.begin(async tx=>{await lockScopedEntitlements(tx,subject);refundReady();await refundGate;});
    await refundHeld;
    const refund=store.apply({...purchase,kind:"refund" as const,refundFraction:100000,signedAt:now.getTime()+1});
    try {await waitForDbWait();} finally {refundRelease();}
    await refundLock;assert.equal((await refund).status,"revoked");
    const otherPurchase={...purchase,userId:other,transactionId:"998877665545"};
    let crossReady!:()=>void,crossRelease!:()=>void;
    const crossHeld=new Promise<void>(r=>{crossReady=r}),crossGate=new Promise<void>(r=>{crossRelease=r});
    const cross=sql.begin(async tx=>{await lockScopedEntitlements(tx,subject);crossReady();await crossGate;});
    await crossHeld;
    try {assert.equal((await store.apply(otherPurchase)).status,"credited","different user's real payment must progress");}
    finally {crossRelease();await cross;}
    let deleteReady!:()=>void,deleteRelease!:()=>void;
    const deleteHeld=new Promise<void>(r=>{deleteReady=r}),deleteGate=new Promise<void>(r=>{deleteRelease=r});
    const policyLock=sql.begin(async tx=>{await lockScopedEntitlements(tx,subject);deleteReady();await deleteGate;});
    await deleteHeld;
    const policyDelete=sql`DELETE FROM credit_user_policies WHERE user_id=${subject}::uuid AND environment='sandbox'`.then(x=>x);
    try {await waitForDbWait();} finally {deleteRelease();}
    await policyLock;assert.equal((await policyDelete).count,1);
  } finally {await sql.end();}
});
