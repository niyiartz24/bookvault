// Offline tests. No live secrets, network, Paystack account or Supabase project.
import { handler } from "../supabase/functions/bookvault-payments/index.ts";
const origin = "https://bookvault.example";
const id = "9d1a43da-3875-4cd4-8831-1bf3aff231bc";
const ref = "bv-" + id;
const key = "sk_test_fixture", whsec = "whsec_fixture";
const email = "reader@example.org";
const charge = {
  status: "success",
  reference: ref,
  domain: "test",
  currency: "NGN",
  amount: 100000,
  fees: 2000,
  customer: { email },
};
const headers = { origin, authorization: "Bearer buyer" };
const rpc: string[] = [];
let tx: Record<string, unknown> = charge;
let last: Record<string, unknown> = {};
let init: Record<string, unknown> = {};
const json = (d: unknown, status = 200) => Response.json(d, { status });
function expect(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(JSON.stringify({ actual, expected }));
}
const fake: typeof fetch = async (url, options) => {
  const path = new URL(String(url)).pathname;
  const body = options?.body ? JSON.parse(String(options.body)) : {};
  if (path === "/auth/v1/user") {
    return new Headers(options?.headers).get("authorization") === "Bearer buyer"
      ? json({ id, email_confirmed_at: "today" })
      : json({}, 401);
  }
  if (path.startsWith("/rest/v1/rpc/")) {
    expect(new Headers(options?.headers).get("apikey"), "fixture-server");
    const fn = path.split("/").pop()!;
    rpc.push(fn);
    last = body;
    if (fn === "bv_prepare") {
      expect(body, { p_buyer: id, p_book: id, p_expected: 100000, p_mode: "test" });
      return json({ ref, amount: 100000, email });
    }
    if (fn === "bv_lookup") return json({ amount: 100000, email, book: id });
    if (fn === "bv_confirm") return json({ state: "paid", book: id });
    if (fn === "bv_link" || fn === "bv_hold") return json(true);
  }
  if (path === "/transaction/initialize") {
    init = body;
    return json({
      status: true,
      data: { reference: ref, authorization_url: "https://checkout.paystack.com/abc" },
    });
  }
  if (path === "/transaction/verify/" + ref) return json({ status: true, data: tx });
  throw Error("Unexpected request");
};
const send = (payload: unknown, h: HeadersInit = headers) =>
  handler(
    new Request("https://mock.example/payments", {
      method: "POST",
      headers: h,
      body: JSON.stringify(payload),
    }),
  );
async function sign(body: string, secret: string) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  return Array.from(
    new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(body))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
const verify = { action: "verify", reference: ref };
const event = { event: "charge.success", data: { reference: ref, fees: 0 } };
const signed = async (payload: unknown) =>
  send(payload, { "x-paystack-signature": await sign(JSON.stringify(payload), key) });
const tests: Record<string, () => Promise<void>> = {
  "Supabase Auth and exact browser origin required": async () => {
    expect((await send(verify, { origin })).status, 401);
    expect((await send(verify, { origin, authorization: "Bearer invalid" })).status, 401);
    expect((await send(verify, { ...headers, origin: "https://other.example" })).status, 403);
    expect(rpc, []);
  },
  "checkout ignores forged buyer, recipient, split, amount and callback": async () => {
    const res = await send({
      action: "checkout",
      book: id,
      expected: 100000,
      amount: 2,
      buyer: "other",
      email: "other",
      subaccount: "other",
      callback_url: "https://other.example",
    });
    expect(res.status, 200);
    expect(init, {
      amount: "100000",
      currency: "NGN",
      email,
      reference: ref,
      callback_url: origin + "/?book=" + id + "&bv_return=1",
    });
    expect(rpc, ["bv_prepare", "bv_link"]);
  },
  "callback uses API fees even when client lies": async () => {
    expect((await (await send({ ...verify, fees: 1 })).json()).state, "paid");
    expect(last, { p_ref: ref, p_mode: "test", p_amount: 100000, p_fee: 2000, p_email: email });
  },
  "invalid or tampered webhook denied": async () => {
    expect((await send(event, { "x-paystack-signature": "00" })).status, 401);
    expect(
      (await send(event, { "x-paystack-signature": await sign(JSON.stringify(event) + " ", key) })).status,
      401,
    );
    expect(rpc, []);
  },
  "signed legacy webhook is independently reverified": async () => {
    expect((await signed(event)).status, 200);
    expect(last.p_fee, 2000);
  },
  "timestamped header accepts rotation and rejects stale signatures and downgrade": async () => {
    Deno.env.set("PAYSTACK_WEBHOOK_SECRET", whsec);
    const t = Math.floor(Date.now() / 1000);
    for (const stamp of [t, t - 700]) {
      const v1 = await sign(stamp + "." + JSON.stringify(event), whsec);
      expect(
        (await send(event, { "paystack-signature": "t=" + stamp + ",v1=whk_a:bad,v1=whk_b:" + v1 })).status,
        stamp === t ? 200 : 401,
      );
    }
    expect((await signed(event)).status, 401);
  },
  "refund and dispute events freeze linked sale": async () => {
    for (const name of ["refund.processed", "charge.dispute.create"]) {
      expect((await signed({ event: name, data: { id: 42, transaction: { reference: ref } } })).status, 200);
      expect(rpc.at(-1), "bv_hold");
    }
  },
  "pending transaction never grants access": async () => {
    tx = { ...charge, status: "pending" };
    expect((await (await send(verify)).json()).state, "pending");
    expect(rpc, ["bv_lookup"]);
  },
  "amount, currency, fee, buyer, mode and reference must match": async () => {
    for (
      const change of [
        { amount: 99999 },
        { currency: "USD" },
        { fees: null },
        { fees: 1.1 },
        { fees: -1 },
        { fees: 100001 },
        { customer: { email: "different" } },
        { domain: "live" },
        { reference: "other" },
      ]
    ) {
      tx = { ...charge, ...change };
      expect((await send(verify)).status, 503);
    }
    expect(rpc.includes("bv_confirm"), false);
  },
};
for (const [name, test] of Object.entries(tests)) {
  Deno.test(name, async () => {
    const real = globalThis.fetch;
    const cfg: Record<string, string> = {
      BOOKVAULT_SITE_URL: origin + "/",
      SUPABASE_URL: "https://mock.example",
      PAYSTACK_SECRET_KEY: key,
      SUPABASE_ANON_KEY: "fixture-public",
      SUPABASE_SERVICE_ROLE_KEY: "fixture-server",
      SUPABASE_SECRET_KEYS: "{}",
      SUPABASE_PUBLISHABLE_KEYS: "{}",
      PAYSTACK_WEBHOOK_SECRET: "",
    };
    const before = Object.keys(cfg).map((k) => [k, Deno.env.get(k)] as const);
    try {
      for (const [k, v] of Object.entries(cfg)) Deno.env.set(k, v);
      globalThis.fetch = fake;
      rpc.length = 0;
      tx = charge;
      await test();
    } finally {
      globalThis.fetch = real;
      for (const [k, v] of before) {
        if (v === undefined) Deno.env.delete(k);
        else Deno.env.set(k, v);
      }
    }
  });
}
