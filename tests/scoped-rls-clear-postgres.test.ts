import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";

const url=process.env.SCOPED_RLS_TEST_DATABASE_URL;
test("the observed own-row RLS policy permits an empty direct delete",{skip:!url},async()=>{
  const parsed=new URL(url!);assert.ok(["127.0.0.1","localhost","[::1]"].includes(parsed.hostname));assert.equal(parsed.pathname,"/tuji_scoped_rls_test");
  const sql=postgres(url!,{max:1,onnotice:()=>{}}),subject="00000000-0000-4000-8000-000000000081";
  try {
    await sql`CREATE ROLE authenticated NOLOGIN`;
    await sql`CREATE SCHEMA auth`;
    await sql`CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$`;
    await sql`CREATE TABLE user_cards(user_id uuid NOT NULL,card_id int NOT NULL,PRIMARY KEY(user_id,card_id))`;
    await sql`CREATE TABLE user_words(user_id uuid NOT NULL,word_id text NOT NULL,PRIMARY KEY(user_id,word_id))`;
    await sql`ALTER TABLE user_cards ENABLE ROW LEVEL SECURITY`;
    await sql`ALTER TABLE user_words ENABLE ROW LEVEL SECURITY`;
    await sql`CREATE POLICY user_cards_own ON user_cards FOR ALL USING(auth.uid()=user_id) WITH CHECK(auth.uid()=user_id)`;
    await sql`CREATE POLICY user_words_own ON user_words FOR ALL USING(auth.uid()=user_id) WITH CHECK(auth.uid()=user_id)`;
    await sql`GRANT USAGE ON SCHEMA auth TO authenticated`;
    await sql`GRANT SELECT,DELETE ON user_cards,user_words TO authenticated`;
    await sql.begin(async tx=>{
      await tx`SET LOCAL ROLE authenticated`;
      await tx`SELECT set_config('request.jwt.claim.sub',${subject},true)`;
      const cards=await tx`DELETE FROM user_cards WHERE user_id=${subject}::uuid`;
      const words=await tx`DELETE FROM user_words WHERE user_id=${subject}::uuid`;
      assert.equal(cards.count,0);assert.equal(words.count,0);
    });
  } finally {await sql.end();}
});
