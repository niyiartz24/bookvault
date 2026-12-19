// Single Supabase Edge Function. Never serve this source as the frontend.
// All order writes use narrowly scoped RPCs after Auth or Paystack verification.
const enc = new TextEncoder();
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const isRef = (x: unknown): x is string =>
  typeof x === "string" && x.startsWith("bv-") && uuid.test(x.slice(3));
function validURL(value: string) {
  const u = new URL(value);
  if (u.origin !== "https://checkout.paystack.com" || u.username || u.password) throw Error("checkout URL");
  return u.href;
}
async function signed(raw: Uint8Array, headers: Headers, apiKey: string, signingKey: string) {
  let bytes = raw;
  let macs = [headers.get("x-paystack-signature") || ""];
  if (signingKey) {
    const parts = (headers.get("paystack-signature") || "").split(",").map((s) => s.trim());
    const t = parts.filter((s) => s.startsWith("t="));
    const time = t[0]?.slice(2) || "";
    if (t.length !== 1 || !/^\d+$/.test(time) || Math.abs(Date.now() / 1000 - Number(time)) > 300) {
      return false;
    }
    macs = parts.filter((s) => /^v1=whk_[^:]+:/.test(s)).map((s) => s.slice(s.indexOf(":") + 1));
    const prefix = enc.encode(time + ".");
    bytes = new Uint8Array(prefix.length + raw.length);
    bytes.set(prefix);
    bytes.set(raw, prefix.length);
  }
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(signingKey || apiKey),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["verify"],
  );
  for (const hex of macs) {
    if (!/^[a-f0-9]{128}$/.test(hex)) continue;
    const sig = Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
    if (await crypto.subtle.verify("HMAC", key, sig, bytes as Uint8Array<ArrayBuffer>)) return true;
  }
  return false;
}
async function bodyBytes(req: Request, max: number) {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (req.body) {
    for await (const part of req.body) {
      size += part.byteLength;
      if (size > max) throw Error("size");
      parts.push(part);
    }
  }
  const bytes = new Uint8Array(size);
  let pos = 0;
  for (const p of parts) {
    bytes.set(p, pos);
    pos += p.byteLength;
  }
  return bytes;
}
function env(name: string) {
  return Deno.env.get(name)?.trim() || "";
}
function projectKey(group: string, legacy: string): string {
  const keys = JSON.parse(env(group) || "{}");
  return keys.default || env(legacy);
}
export async function handler(req: Request): Promise<Response> {
  const head = new Headers({
    "content-type": "application/json",
    "cache-control": "no-store",
    "vary": "Origin",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers":
      "authorization, apikey, x-client-info, content-type, x-supabase-api-version",
  });
  const reply = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: head });
  const error = (message: string, status = 400) => reply({ error: message }, status);
  try {
    const site = new URL(env("BOOKVAULT_SITE_URL"));
    const secret = env("PAYSTACK_SECRET_KEY");
    const mode = secret.startsWith("sk_live_") ? "live" : secret.startsWith("sk_test_") ? "test" : null;
    const root = env("SUPABASE_URL").replace(/\/$/, "");
    const admin = projectKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
    const pub = projectKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
    if (
      !mode || !root || !admin || !pub || site.search || site.hash || site.username || site.password ||
      (site.protocol !== "https:" && !(mode === "test" && ["localhost", "127.0.0.1"].includes(site.hostname)))
    ) {
      throw Error("configuration");
    }
    const hook = req.headers.has("paystack-signature") || req.headers.has("x-paystack-signature");
    if (!hook) {
      if (req.headers.get("origin") !== site.origin) return error("Invalid origin", 403);
      head.set("access-control-allow-origin", site.origin);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: head });
    }
    if (req.method !== "POST") return error("POST required", 405);
    const raw = await bodyBytes(req, hook ? 524288 : 4096);
    let user: string | null = null;
    const remote = (url: string, init: RequestInit) =>
      fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(7500) });
    if (hook) {
      if (!await signed(raw, req.headers, secret, env("PAYSTACK_WEBHOOK_SECRET"))) {
        return error("Invalid signature", 401);
      }
    } else {
      const token = req.headers.get("authorization") || "";
      if (!/^Bearer \S+$/i.test(token)) return error("Sign in again", 401);
      const res = await remote(root + "/auth/v1/user", { headers: { apikey: pub, authorization: token } });
      if (!res.ok) return error("Sign in again", 401);
      const profile = await res.json();
      if (!uuid.test(profile.id) || profile.is_anonymous || !profile.email_confirmed_at) {
        return error("Confirm your email first", 403);
      }
      user = profile.id;
    }
    const input = JSON.parse(new TextDecoder().decode(raw));
    const rpc = async (name: string, body: object) => {
      const headers: Record<string, string> = { apikey: admin, "Content-Type": "application/json" };
      if (!admin.startsWith("sb_secret_")) headers.authorization = "Bearer " + admin;
      const res = await remote(root + "/rest/v1/rpc/" + name, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      if (!res.ok) throw Error(name);
      const s = await res.text();
      return s ? JSON.parse(s) : null;
    };
    const paystack = async (path: string, body?: object) => {
      const res = await remote("https://api.paystack.co/transaction/" + path, {
        method: body ? "POST" : "GET",
        headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) throw Error("gateway");
      const result = await res.json();
      if (result.status !== true || !result.data) throw Error("gateway response");
      return result.data;
    };
    if (!hook && input.action === "checkout") {
      if (!uuid.test(input.book) || !Number.isSafeInteger(input.expected) || input.expected <= 0) {
        return error("Invalid book or price");
      }
      const order = await rpc("bv_prepare", {
        p_buyer: user,
        p_book: input.book,
        p_expected: input.expected,
        p_mode: mode,
      });
      const messages: Record<string, string> = {
        price: "The price has changed. Refresh to see the new price.",
        unavailable: "Refresh the catalogue to check access before paying.",
        disabled: "Checkout is currently unavailable.",
        confirm: "Confirm your email first.",
        busy: "Please wait before trying again. If charged, check your payment.",
      };
      if (order.error) return error(messages[order.error] || "Checkout unavailable", 409);
      if (!isRef(order.ref)) throw Error("invalid order");
      if (order.url) return reply({ url: validURL(order.url), reference: order.ref, mode });
      site.searchParams.set("book", input.book);
      site.searchParams.set("bv_return", "1");
      const tx = await paystack("initialize", {
        amount: String(order.amount),
        currency: "NGN",
        email: order.email,
        reference: order.ref,
        callback_url: site.href,
      });
      if (tx.reference !== order.ref) throw Error("reference");
      const url = validURL(tx.authorization_url);
      if (!await rpc("bv_link", { p_ref: order.ref, p_url: url })) throw Error("order changed");
      return reply({ url, reference: order.ref, mode });
    }
    let ref = input.reference;
    if (hook) {
      const d = input.data || {};
      if (typeof input.event !== "string") return error("Invalid event");
      if (/^(refund\.|charge\.dispute\.)/.test(input.event)) {
        const linked = [d.transaction?.reference, d.transaction_reference, d.transaction_ref, d.reference]
          .find(isRef);
        if (linked) {
          await rpc("bv_hold", {
            p_ref: linked,
            p_event: input.event,
            p_key: String(d.id ?? d.refund_reference ?? "event").slice(0, 100),
            p_mode: mode,
          });
        } else console.warn("Reconcile unlinked Paystack refund or dispute manually.");
        return reply({ received: true });
      }
      if (input.event !== "charge.success" || !isRef(d.reference)) return reply({ received: true });
      ref = d.reference;
    } else if (input.action !== "verify" || !isRef(ref)) return error("Invalid payment request");
    const order = await rpc("bv_lookup", { p_ref: ref, p_buyer: user, p_mode: mode });
    if (!order) {
      return hook
        ? reply({ received: true })
        : error("Check the reference and sign in with the purchasing account.", 404);
    }
    const tx = await paystack("verify/" + encodeURIComponent(ref));
    if (tx.reference !== ref || tx.domain !== mode) throw Error("wrong reference or mode");
    if (tx.status !== "success") {
      if (tx.status === "reversed") {
        await rpc("bv_hold", { p_ref: ref, p_mode: mode, p_event: "reversed", p_key: "verify" });
      }
      if (hook && tx.status !== "reversed") return error("Awaiting verification", 503);
      return reply({ state: tx.status === "reversed" ? "review" : "pending", book: order.book });
    }
    const email = String(tx.customer?.email || "").trim().toLowerCase();
    if (
      tx.currency !== "NGN" || tx.amount !== order.amount || !Number.isSafeInteger(tx.amount) ||
      !Number.isSafeInteger(tx.fees) || tx.fees < 0 || tx.fees > tx.amount || email !== order.email
    ) {
      throw Error("transaction mismatch");
    }
    const result = await rpc("bv_confirm", {
      p_ref: ref,
      p_mode: mode,
      p_amount: tx.amount,
      p_fee: tx.fees,
      p_email: email,
    });
    return hook ? reply({ received: true }) : reply(result);
  } catch (err) {
    // Avoid logging provider payloads, customer identities, keys or URLs.
    const msg = err instanceof Error ? err.message : "";
    if (msg === "size" || err instanceof SyntaxError) return error("Invalid request", 400);
    console.error(
      "BookVault payment check failed",
      /^(bv_\w+|configuration|gateway|transaction mismatch|wrong reference or mode)$/.test(msg)
        ? msg
        : "service error",
    );
    return error("Payment service unavailable. If charged, check payment before trying again.", 503);
  }
}
if (import.meta.main) Deno.serve(handler);
