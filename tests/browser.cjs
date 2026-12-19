// Run against a local, intercepted page. No live network or payments.
const { chromium } = require("playwright"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const source = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8");
const script = source("script.js").replace("YOUR_SUPABASE_PROJECT_URL", "https://mock.example").replace(
  "YOUR_SUPABASE_ANON_KEY",
  "fixture-public-value-long-enough-for-test",
);
const html = source("index.html");
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
assert.equal(ids.length, new Set(ids).size);
function mock(kind) {
  const store = { id: "s", name: "River Press", slug: "river-press" };
  const title = {
    id: "b",
    title: "Field notes",
    file_format: "PDF",
    tenant_id: "s",
    tenant_name: store.name,
    price_ngn: 1000,
    is_paid: true,
    is_published: true,
    formats: ["PDF"],
  };
  const t = {
    gross: 100000,
    fees: 2000,
    commission: 4900,
    earned: 93100,
    held: 0,
    reserved: 0,
    paid: 0,
    available: 93100,
  };
  let bought = false,
    hasRequest = kind === "reviewer",
    row = {
      id: "i",
      name: store.name,
      slug: store.slug,
      tenant: store.id,
      state: "pending",
      amount: 45000,
      bank: "Test Bank",
      last4: "5678",
      created_at: "2026-01-01",
    };
  let session = kind === "guest" ? null : { user: { id: "u", email: "test@example.org" } }, listener;
  const calls = window.calls = [];
  window.supabase = {
    createClient() {
      return {
        auth: {
          getSession: async () => ({ data: { session } }),
          onAuthStateChange: (f) => listener = f,
          signOut: async () => {
            listener("SIGNED_OUT", null);
            return {};
          },
          signInWithPassword: async () => {
            session = { user: { id: "u", email: "test@example.org" } };
            listener("SIGNED_IN", session);
            return { data: { session } };
          },
        },
        from(name) {
          const data = {
            profiles: { is_admin: false },
            tenant_members: kind === "owner"
              ? [{ tenant_id: "s", role: "owner" }, { tenant_id: "z", role: "admin" }]
              : [],
            tenants: [store, { id: "z", name: "Another store", slug: "another" }],
            public_books: [{ ...title, purchased: bought, can_access: bought }],
            admin_books: [title],
          }[name] || [];
          const q = { then: (resolve) => resolve({ data }) };
          for (const k of ["eq", "select", "order", "maybeSingle", "limit", "in", "range"]) q[k] = () => q;
          return q;
        },
        functions: {
          invoke: async (_, args) => {
            calls.push(args.body);
            if (args.body.action === "checkout") {
              return {
                data: { url: "https://checkout.paystack.com/test", mode: "test" },
              };
            }
            bought = true;
            return { data: { state: "paid", book: "b" } };
          },
        },
        rpc: async (name, args) => {
          calls.push({ name, ...args });
          let data;
          switch (name) {
            case "bv_access":
              data = {
                mode: "test",
                enabled: true,
                reviewer: kind === "reviewer",
                pending: hasRequest ? 1 : 0,
              };
              break;
            case "bv_wallet":
              data = {
                totals: t,
                sales: [{
                  title: title.title,
                  gross: 100000,
                  commission: 4900,
                  fee: 2000,
                  net: 93100,
                  status: "Verified",
                  verified_at: "2026-01-01",
                }],
                requests: hasRequest ? [row] : [],
              };
              break;
            case "bv_latest":
              data = "bv-ref";
              break;
            case "bv_request":
              hasRequest = true;
              t.available -= args.p_amount;
              t.reserved = args.p_amount;
              data = "i";
              break;
            case "bv_queue":
              data = { issues: [], requests: (row.state === "paid") === args.p_closed ? [row] : [] };
              break;
            case "bv_review":
              row.state = args.p_to;
              row.payment_ref = args.p_note;
              break;
            case "bv_destination":
              data = { name: "Test <img>", bank: "Test Bank", account: "0012345678" };
              break;
          }
          return { data };
        },
      };
    },
  };
}
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ["--no-sandbox"],
  });
  try {
    for (
      const [kind, width] of [["owner", 360], ["reviewer", 390], ["reader", 1280], ["guest", 360], [
        "checkout",
        412,
      ], ["callback", 390]]
    ) {
      const page = await browser.newPage({ viewport: { width, height: 820 } });
      page.setDefaultTimeout(4500);
      const errors = [];
      page.on("pageerror", (e) => {
        errors.push(String(e));
        console.error(e);
      });
      page.on("dialog", (dialog) => dialog.accept(dialog.type() === "prompt" ? "BANKREF123" : undefined));
      await page.addInitScript(mock, kind);
      await page.route("**/*", async (r) => {
        const u = new URL(r.request().url());
        if (u.hostname === "checkout.paystack.com") {
          return r.fulfill({ contentType: "text/html", body: "Hosted checkout" });
        }
        if (u.hostname !== "bookvault.example") return r.abort();
        return r.fulfill(
          u.pathname === "/script.js"
            ? { contentType: "text/javascript", body: script }
            : u.pathname === "/style.css"
            ? { contentType: "text/css", body: source("style.css") }
            : { contentType: "text/html", body: html },
        );
      });
      await page.goto(
        "https://bookvault.example/" +
          (kind === "callback" ? "?bv_return=1&book=b&reference=bv-ref&trxref=bv-ref" : ""),
      );
      const click = (s) => page.locator(s).click();
      const wait = (s) => page.locator(s).waitFor();
      const noOverflow = async (selector) => {
        const sizes = await page.locator(selector).evaluate((e) => [e.clientWidth, e.scrollWidth]);
        assert.ok(sizes[1] <= sizes[0] + 1, kind + " overflow " + sizes);
      };
      await wait("#bookGrid .book-card");
      await noOverflow("body");
      if (kind === "owner" || kind === "reviewer") {
        await click("#authButton");
        if (kind === "owner") {
          await click("#walletTab");
          await wait("#withdrawToggle");
          await noOverflow("#adminModal");
          assert.match(await page.innerText("#financeBody"), /931\.00/);
          if (process.env.BV_SHOTS) await page.screenshot({ path: "owner.png" });
          await click("#withdrawToggle");
          for (
            const [name, value] of Object.entries({
              amount: "450",
              bank: "Test Bank",
              beneficiary: "Test User",
              account: "0012345678",
            })
          ) {
            await page.fill('#withdrawForm [name="' + name + '"]', value);
          }
          await click("#withdrawForm button[type=submit]");
          await wait("[data-request]");
          assert.match(await page.innerText("#financeBody"), /481\.00/);
          assert.equal(await page.evaluate(() => calls.find((c) => c.name === "bv_request").p_amount), 45000);
          await page.selectOption("#tenantSelect", "z");
          assert.equal(await page.innerText("#financeBody"), "");
          assert.equal(await page.isVisible("#walletTab"), false);
        } else {
          await click("#queueTab");
          await click('[data-to="processing"]');
          await click('[data-to="details"]');
          await wait(".bank-preview");
          await noOverflow("#adminModal");
          assert.match(await page.innerText(".recipient"), /0012345678/);
          assert.equal(await page.locator(".recipient img").count(), 0);
          if (process.env.BV_SHOTS) await page.screenshot({ path: "reviewer.png" });
          await click('[data-to="paid"]');
          await click("#queueHistory");
          await wait('[data-status="paid"]');
          assert.doesNotMatch(await page.innerText("#financeBody"), /0012345678/);
        }
        await click("#signOutBtn");
        await page.waitForFunction(() => document.querySelector("#authButton").textContent === "Sign in");
        assert.equal(await page.innerText("#financeBody"), "");
      } else {
        if (kind !== "callback") await click("#bookGrid .book-card");
        if (kind === "guest") {
          await click("#payBookBtn");
          await page.fill("#authEmail", "test@example.org");
          await page.fill("#authPassword", "only-fixture");
          await click("#authSubmit");
        }
        if (kind === "checkout") {
          await click("#payBookBtn");
          await page.waitForURL("https://checkout.paystack.com/test");
        } else {
          if (kind !== "callback") await click("#checkBookBtn");
          await wait("#readBookBtn");
          await noOverflow("#bookModal");
          assert.match(await page.innerText("#downloadMessage"), /verified/);
          assert.ok(!page.url().includes("reference"));
          await click('[data-close="bookModal"]');
          await click('[data-shelf-tab="purchases"]');
          await wait("#personalGrid .book-card");
        }
      }
      assert.deepEqual(errors, []);
      console.log("PASS", kind, width);
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
