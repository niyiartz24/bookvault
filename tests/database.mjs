/** Only an empty disposable local PostgreSQL cluster. Creates a temporary database. */
import pg from "pg";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID as uuid } from "node:crypto";
const options = {
  host: "127.0.0.1",
  port: Number(process.env.PGPORT || 54388),
  user: "postgres",
  database: "postgres",
};
const cluster = new pg.Client(options);
await cluster.connect();
const name = "bookvault_trial_" + Date.now(), clients = [];
async function connect() {
  const c = new pg.Client({ ...options, database: name });
  await c.connect();
  clients.push(c);
  return c;
}
let checks = 0;
function eq(actual, expected) {
  assert.deepEqual(actual, expected);
  checks++;
}
async function deny(p, pattern = /permission denied|access required|row-level security/i) {
  await assert.rejects(p, pattern);
  checks++;
}
const users = Array.from({ length: 7 }, () => uuid());
const [owner, buyer, other, reviewer, admin, manager, reader] = users;
async function as(c, id, role = "authenticated") {
  await c.query("reset role");
  await c.query("select set_config('request.jwt.claim.sub',$1,false)", [id || ""]);
  await c.query("set role " + role);
}
const query = (c) => async (sql, ...args) => (await c.query(sql, args)).rows;
const single = (c) => async (sql, ...args) => Object.values((await query(c)(sql, ...args))[0])[0];
const file = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");
try {
  await cluster.query("create database " + name);
  const c = await connect(), q = query(c), one = single(c);
  await q(`do $$ declare r text; begin
   foreach r in array array['anon','authenticated','service_role'] loop
   if not exists(select from pg_roles where rolname=r) then execute 'create role '||r; end if;
   end loop; end $$;
 create schema auth; create schema storage;
 create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz default now(),raw_user_meta_data jsonb);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
 create table storage.objects(bucket_id text,name text,primary key(bucket_id,name));
 alter table storage.objects enable row level security;
 grant usage on schema auth,storage to anon,authenticated,service_role;
 grant select,insert,update,delete on storage.objects to anon,authenticated;
 alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
 alter default privileges in schema public grant all on functions to anon,authenticated,service_role;`);
  await q(file("supabase-setup.sql"));
  for (const id of users) await q("insert into auth.users(id,email) values($1,$2)", id, id + "@example.org");
  await q("update profiles set is_admin=true where id=$1", admin);
  const free = uuid();
  await q(
    "insert into books(id,title,storage_path,file_format,is_published) values($1,'Legacy PDF','legacy/f.pdf','PDF',true)",
    free,
  );
  await q("insert into storage.objects values('book-files','legacy/f.pdf')");
  for (
    const f of ["bookvault-v2-migration.sql", "bookvault-v3-migration.sql", "bookvault-v3.1-payments.sql"]
  ) await q(file(f));
  console.log("V1 + V2 + V3 + V3.1 installed with legacy PDF");
  await q("select bv_finance.configure($1,'test')", reviewer);
  await deny(q("select bv_finance.configure($1,'live')", reviewer), /separate/);
  await as(c, owner);
  const store = await one("select id from create_bookvault_tenant('Store one','first')");
  const book = uuid(), path = store + "/" + book + "/story.epub";
  await q("insert into storage.objects values('book-files',$1)", path);
  await q(
    "insert into books(id,tenant_id,title,is_published,storage_path,file_format,is_paid,price_ngn) values($1,$2,'Story',true,$3,'EPUB',true,1000)",
    book,
    store,
    path,
  );
  eq((await q("delete from storage.objects where name=$1 returning name", path)).length, 0);
  await as(c, other);
  const second = await one("select id from create_bookvault_tenant('Store two','second')");
  await deny(
    q(
      "insert into books(tenant_id,title,storage_path,file_format,is_published) values($1,'Copy',$2,'EPUB',true)",
      second,
      path,
    ),
    /own private/,
  );
  await deny(q("select bv_wallet($1)", store));
  await deny(q("select * from bv_finance.orders"));
  await deny(q("select bv_confirm('x','test',100,0,'x')"));
  await as(c, null, "postgres");
  await q("insert into tenant_members values($1,$2,'admin',now())", store, manager);
  await q(
    "create policy overly_broad_legacy_read on storage.objects for select to anon,authenticated using(true)",
  );
  await as(c, null, "anon");
  eq((await q("select * from storage.objects")).length, 0);
  eq((await q("select * from public_books")).length, 2);
  await deny(q("select bv_access()"));
  await as(c, buyer);
  eq(await one("select storage_path from request_book_download($1,'PDF')", free), "legacy/f.pdf");
  await deny(q("select * from request_book_download($1,'EPUB')", book), /access/);
  await deny(q("select * from get_book_file_for_reading($1)", book), /access/);
  eq((await q("select * from storage.objects where name=$1", path)).length, 0);
  await deny(q("update book_purchases set status='paid'"));
  await deny(q("select bv_prepare($1,$2,100000,'test')", buyer, book));
  await as(c, null, "service_role");
  const prep = (id, price) => one("select bv_prepare($1,$2,$3,'test')", id, book, price);
  eq((await prep(buyer, 100)).error, "price");
  const { ref, amount, email } = await prep(buyer, 100000);
  eq(amount, 100000);
  eq(await one("select bv_link($1,'https://checkout.paystack.com/example')", ref), true);
  eq((await prep(buyer, 100000)).ref, ref);
  eq(await one("select bv_lookup($1,$2,'test')", ref, other), null);
  const verify = (db, r = ref, f = 2000, e = email) =>
    single(db)("select bv_confirm($1,'test',100000,$2,$3)", r, f, e);
  await deny(verify(c, ref, 100001), /mismatch/);
  await deny(verify(c, ref, 2000, "bad@example.org"), /mismatch/);
  const parallel = await connect();
  await as(parallel, null, "service_role");
  eq((await Promise.all([verify(c), verify(parallel)])).map((x) => x.state), ["paid", "paid"]);
  await as(c, buyer);
  eq((await q("select * from book_purchases")).length, 1);
  eq(await one("select storage_path from request_book_download($1,'EPUB')", book), path);
  eq((await q("select * from storage.objects where name=$1", path)).length, 1);
  await as(c, owner);
  eq((await q("select * from book_purchases")).length, 0);
  eq(await one("select unique_downloaders from admin_books where id=$1", book), "1");
  await deny(q("select admin_delete_book($1)", book), /Unpublish/);
  const wallet = () => one("select bv_wallet($1)", store);
  eq((await wallet()).totals, {
    gross: 100000,
    fees: 2000,
    commission: 4900,
    earned: 93100,
    held: 0,
    reserved: 0,
    paid: 0,
    available: 93100,
  });
  await q("update books set is_published=false where id=$1", book);
  await as(c, buyer);
  eq(await one("select purchased from public_books where id=$1", book), true);
  eq(await one("select storage_path from get_book_file_for_reading($1)", book), path);
  await as(c, owner);
  await q("update books set is_published=true where id=$1", book);
  const withdraw = (db, id, amount) =>
    single(db)("select bv_request($1,$2,$3,'Test Bank','Test Account','0012345678')", store, id, amount);
  await deny(withdraw(c, uuid(), 0), /valid amount/);
  await deny(withdraw(c, uuid(), 93101), /Insufficient/);
  await as(parallel, owner);
  const ids = [uuid(), uuid()];
  const batch = await Promise.allSettled([withdraw(c, ids[0], 80000), withdraw(parallel, ids[1], 80000)]);
  eq(batch.filter((r) => r.status === "fulfilled").length, 1);
  eq(batch.filter((r) => r.reason?.message?.includes("Insufficient")).length, 1);
  const first = batch.find((r) => r.status === "fulfilled").value;
  eq(await withdraw(c, first, 80000), first);
  eq((await wallet()).totals.available, 13100);
  const queue = () => one("select bv_queue()");
  const review = (id, from, to, note = "") => one("select bv_review($1,$2,$3,$4)", id, from, to, note);
  const recipient = (id) => one("select bv_destination($1)", id);
  eq((await wallet()).requests[0].account_no, undefined);
  await deny(review(first, "pending", "processing"), /reviewer/);
  for (const role of [manager, admin, other, buyer]) {
    await as(c, role);
    await deny(wallet());
    await deny(queue(), /reviewer/);
    await deny(recipient(first), /reviewer/);
    await deny(withdraw(c, uuid(), 200));
    await deny(q("update profiles set is_admin=true"));
  }
  await as(c, reviewer);
  eq((await one("select bv_access()")).pending, 1);
  eq((await queue()).requests[0].id, first);
  eq(await recipient(first), null);
  await deny(review(first, "pending", "paid", "bank01"), /Invalid/);
  await review(first, "pending", "processing");
  await deny(review(first, "pending", "processing"), /changed/);
  eq((await recipient(first)).account, "0012345678");
  await deny(review(first, "processing", "paid", ""), /Invalid/);
  await review(first, "processing", "rejected", "Incorrect destination");
  eq(await recipient(first), null);
  await as(c, owner);
  eq((await wallet()).totals.available, 93100);
  const next = await withdraw(c, uuid(), 60000);
  await as(c, reviewer);
  await review(next, "pending", "processing");
  await review(next, "processing", "paid", "BANK1234");
  await deny(review(next, "processing", "paid", "BANK1234"), /changed/);
  eq((await queue()).requests.length, 0);
  eq(await recipient(next), null);
  await as(c, owner);
  eq((await wallet()).totals.available, 33100);
  const last = await withdraw(c, uuid(), 33100);
  await as(c, reviewer);
  await review(last, "pending", "processing");
  await deny(review(last, "processing", "paid", "bank1234"), /already/);
  await as(c, null, "service_role");
  const hold = () => q("select bv_hold($1,'refund.processed','123','test')", ref);
  await hold();
  await hold();
  await as(c, reviewer);
  await deny(review(last, "processing", "paid", "BANK4444"), /hold/);
  await review(last, "processing", "rejected", "Hold in effect");
  await as(c, owner);
  eq((await wallet()).totals.available, -60000);
  await as(c, null, "postgres");
  await q("select bv_finance.resolve($1,'reverse','Refund confirmed')", ref);
  await as(c, buyer);
  await deny(q("select * from get_book_file_for_reading($1)", book), /access/);
  await as(c, null, "service_role");
  eq((await verify(c)).state, "reversed");
  const round = await prep(reader, 100000);
  await verify(c, round.ref, 1990, round.email);
  await as(c, owner);
  eq((await wallet()).totals.commission, 4901); // 98010 * 0.05 = 4900.5
  eq((await wallet()).totals.earned, 93109);
  await as(c, null, "postgres");
  eq(await one("select count(*) from bv_finance.withdrawals where account_no is not null"), "0");
  await q("select bv_finance.configure($1,'test')", other);
  await as(c, reviewer);
  await deny(queue(), /reviewer/);
  await as(c, other);
  eq((await one("select bv_access()")).reviewer, true);
  // Exercise the actual edge handler against SQL. Only HTTP services are simulated.
  const { handler } = await import("../supabase/functions/bookvault-payments/index.ts");
  const originalFetch = globalThis.fetch;
  const apiKey = "sk_test_integration";
  const site = "https://bookvault.example";
  const env = {
    SUPABASE_URL: "https://mock.example",
    SUPABASE_SERVICE_ROLE_KEY: "service-role-fixture",
    SUPABASE_ANON_KEY: "anon-fixture",
    BOOKVAULT_SITE_URL: site + "/",
    PAYSTACK_SECRET_KEY: apiKey,
  };
  globalThis.Deno = { env: { get: (key) => env[key] } };
  const api = await connect();
  await as(api, null, "service_role");
  const purchaser = other;
  let initiated;
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    if (path === "/auth/v1/user") return Response.json({ id: purchaser, email_confirmed_at: "today" });
    if (path.startsWith("/rest/v1/rpc/")) {
      const fn = path.split("/").pop();
      if (!["bv_prepare", "bv_link", "bv_lookup", "bv_confirm", "bv_hold"].includes(fn)) {
        throw Error("Unexpected RPC");
      }
      const keys = Object.keys(body);
      if (!keys.every((x) => /^p_[a-z]+$/.test(x))) throw Error("Unexpected argument");
      const args = keys.map((k, i) => k + "=> $" + (i + 1));
      const r = await single(api)("select public." + fn + "(" + args.join(",") + ")", ...Object.values(body));
      return Response.json(r);
    }
    if (path === "/transaction/initialize") {
      initiated = body;
      return Response.json({
        status: true,
        data: { reference: body.reference, authorization_url: "https://checkout.paystack.com/fixture" },
      });
    }
    if (path === "/transaction/verify/" + initiated.reference) {
      return Response.json({
        status: true,
        data: {
          reference: initiated.reference,
          domain: "test",
          status: "success",
          amount: Number(initiated.amount),
          currency: "NGN",
          fees: 2000,
          customer: { email: initiated.email },
        },
      });
    }
    throw Error("Unexpected network request");
  };
  try {
    const invoke = (body, headers = { origin: site, authorization: "Bearer fixture" }) =>
      handler(
        new Request("https://mock.example/functions/v1/bookvault-payments", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
    const start = await invoke({ action: "checkout", book, expected: 100000 });
    eq(start.status, 200);
    const result = await start.json();
    eq(initiated.amount, "100000");
    eq(initiated.email, other + "@example.org");
    eq(initiated.subaccount, undefined);
    const evt = { event: "charge.success", data: { reference: result.reference, fees: 1 } };
    const { createHmac } = await import("node:crypto");
    const sig = createHmac("sha512", apiKey).update(JSON.stringify(evt)).digest("hex");
    eq((await invoke(evt, { "x-paystack-signature": sig })).status, 200);
    eq(await (await invoke({ action: "verify", reference: result.reference })).json(), {
      book,
      state: "paid",
    });
    eq(await one("select bv_latest($1)", book), result.reference);
    eq(await one("select storage_path from get_book_file_for_reading($1)", book), path);
    await as(c, owner);
    const sale = (await wallet()).sales[0];
    eq([sale.gross, sale.fee, sale.commission, sale.net], [100000, 2000, 4900, 93100]);
    eq((await wallet()).totals.earned, 93109 + 93100);
    const amount = (await wallet()).totals.available;
    const payout = await withdraw(c, uuid(), amount);
    eq((await wallet()).totals.available, 0);
    await as(c, other);
    await review(payout, "pending", "processing");
    await review(payout, "processing", "paid", "BANK0005");
    await as(c, owner);
    eq((await wallet()).totals.paid, 93109 + 93100);
    eq((await wallet()).totals.available, 0);
    console.log("Edge to SQL integration passed");
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.Deno;
  }
  console.log("Passed", checks, "database assertions");
} finally {
  await Promise.all(clients.map((c) => c.end()));
  await cluster.query("drop database if exists " + name);
  await cluster.end();
}
