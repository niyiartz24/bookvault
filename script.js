/* BookVault
 * Setup: set SUPABASE_URL and SUPABASE_ANON_KEY below.
 * The anon/publishable key is designed to be public. NEVER put a service-role key here.
 */
(() => {
  "use strict";

  const SUPABASE_URL = "https://ffqtjaoqfdahtdykcjyw.supabase.co";
  const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZmcXRqYW9xZmRhaHRkeWtjanl3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcxOTc2MTksImV4cCI6MjExMjc3MzYxOX0.EWzSnk53_J12CpSdyOh6wkf6EBXMc7rbMWtxmYwPk2Y";
  const BOOK_BUCKET = "book-files";
  const COVER_BUCKET = "book-covers";
  const MAX_BOOK_BYTES = 40 * 1024 * 1024; // 40 MB application-side limit
  const MAX_COVER_BYTES = 3 * 1024 * 1024;
  const configured = SUPABASE_URL.startsWith("https://") &&
    !SUPABASE_URL.includes("YOUR_SUPABASE") &&
    SUPABASE_ANON_KEY.length > 30 &&
    !SUPABASE_ANON_KEY.includes("YOUR_SUPABASE");

  const $ = (id) => document.getElementById(id);
  const els = {
    bookGrid: $("bookGrid"),
    bookCount: $("bookCount"),
    search: $("searchInput"),
    category: $("categoryFilter"),
    sort: $("sortFilter"),
    empty: $("emptyState"),
    setupNotice: $("setupNotice"),
    authModal: $("authModal"),
    authForm: $("authForm"),
    authMessage: $("authMessage"),
    authSubmit: $("authSubmit"),
    authTitle: $("authTitle"),
    authIntro: $("authIntro"),
    authHint: $("authHint"),
    authEmail: $("authEmail"),
    authPassword: $("authPassword"),
    authButton: $("authButton"),
    mobileAuthBtn: $("mobileAuthBtn"),
    heroAccountBtn: $("heroAccountBtn"),
    bannerAccountBtn: $("bannerAccountBtn"),
    headerAdminBtn: $("headerAdminBtn"),
    bookModal: $("bookModal"),
    adminModal: $("adminModal"),
    uploadForm: $("uploadForm"),
    uploadMessage: $("uploadMessage"),
    adminBookList: $("adminBookList"),
    adminStats: $("adminStats"),
    adminIdentity: $("adminIdentity"),
    toastRegion: $("toastRegion"),
    tenantSelect: $("tenantSelect"),
    tenantSwitcherWrap: $("tenantSwitcherWrap"),
    tenantForm: $("tenantForm"),
    tenantMessage: $("tenantMessage"),
    tenantStatus: $("tenantStatus"),
    adminColumns: document.querySelector(".admin-columns"),
    tenantProfileForm: $("tenantProfileForm"),
    tenantProfileMessage: $("tenantProfileMessage"),
  };

  let supabase = null;
  let currentUser = null;
  let profile = null;
  let tenantMemberships = [];
  let activeTenantId = null;
  let activeTenant = null;
  let books = [];
  let selectedBook = null;
  let authMode = "signin";
  let editingBookId = null;
  let busy = false;
  let searchDebounce = null;
  let favoriteIds = new Set();
  let progressByBook = new Map();
  let recentDownloads = [];
  let shelfTab = "favorites";
  let readerBook = null;
  let pdfDocument = null;
  let pdfPage = 1;
  let epubBook = null;
  let epubRendition = null;
  let readerSignedUrl = null;
  let readerSaveTimer = null;
  let sharedLinkHandled = false;

  // Payment access comes from the server. All financial amounts below are integer kobo.
  let rights = {}, view = "store", offset = 0, closed = false, panelVersion = 0;
  let sessionVersion = 0, catalogueVersion = 0, requestedBook = null;
  const callback = new URL(location.href);
  let returnRef = callback.searchParams.get("bv_return") === "1" &&
    (callback.searchParams.get("reference") || callback.searchParams.get("trxref"));
  if (callback.searchParams.has("bv_return")) {
    ["bv_return", "reference", "trxref"].forEach((k) => callback.searchParams.delete(k));
    history.replaceState(null, "", callback);
  }
  const money = (k) =>
    new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", minimumFractionDigits: 2 }).format(
      k / 100,
    );
  const owner = () => activeMembership()?.role === "owner";
  const financeNote = (msg, type) => showMessage($("financeMessage"), msg, type);
  function parseAmount(str) {
    if (!/^\d{1,12}(\.\d{1,2})?$/.test(str)) return 0;
    const [units, part = ""] = str.split(".");
    return Number(units) * 100 + Number(part.padEnd(2, "0"));
  }
  async function rpc(name, args = {}) {
    const { data, error } = await supabase.rpc(name, args);
    if (error) throw error;
    return data;
  }
  async function paymentCall(body) {
    const { data, error } = await supabase.functions.invoke("bookvault-payments", { body });
    if (error) {
      let detail;
      try {
        detail = (await error.context.json()).error;
      } catch {}
      throw new Error(
        detail || "Could not reach checkout. If charged, use Check payment before paying again.",
      );
    }
    return data;
  }
  function checkoutButtons(book, actions) {
    const test = rights.mode === "test";
    const label = !currentUser
      ? "Sign in to purchase"
      : (test ? "Test checkout · " : "Pay with Paystack · ") + money(Math.round(book.price_ngn * 100));
    actions.innerHTML = '<button class="button button-primary" id="payBookBtn"></button>';
    $("payBookBtn").textContent = label;
    $("payBookBtn").onclick = async (event) => {
      if (!currentUser) {
        requestedBook = book.id;
        els.bookModal.close();
        openAuth();
        return;
      }
      const userId = currentUser.id, btn = event.currentTarget;
      const expected = Math.round(book.price_ngn * 100);
      setBusy(btn, true, "Opening Paystack…");
      try {
        const result = await paymentCall({ action: "checkout", book: book.id, expected });
        const dest = new URL(result.url);
        if (
          dest.origin !== "https://checkout.paystack.com" || dest.username || dest.password ||
          result.mode !== rights.mode
        ) {
          throw new Error("Checkout configuration has changed. Refresh before continuing.");
        }
        if (currentUser?.id === userId && selectedBook === book && els.bookModal.open) {
          location.assign(dest.href);
        }
      } catch (err) {
        if (btn.isConnected) showMessage($("downloadMessage"), err.message, "error");
      } finally {
        setBusy(btn, false);
      }
    };
    if (currentUser) {
      $("payBookBtn").disabled = !rights.enabled;
      actions.insertAdjacentHTML(
        "beforeend",
        '<button class="button button-quiet" id="checkBookBtn">Check payment</button><p class="checkout-help" id="paymentHint"></p>',
      );
      $("paymentHint").textContent = !rights.enabled
        ? "Checkout is paused. You can still check an earlier payment."
        : test
        ? "Test mode. Use Paystack test details only."
        : "Already charged? Check your payment before starting another checkout.";
      $("checkBookBtn").onclick = () => checkPayment(book);
    }
  }
  async function checkPayment(book, ref = null) {
    const uid = currentUser?.id;
    const btn = $("checkBookBtn");
    if (!uid || btn?.disabled) return;
    setBusy(btn, true, "Verifying…");
    showMessage($("downloadMessage"), "Verifying the transaction with Paystack…");
    try {
      const reference = ref || await rpc("bv_latest", { p_book: book.id });
      if (!reference) throw new Error("No checkout found for this title on your account.");
      const r = await paymentCall({ action: "verify", reference });
      if (currentUser?.id !== uid || selectedBook !== book || !els.bookModal.open) return;
      if (r.book !== book.id) {
        throw new Error("This reference belongs to another title. Check your Purchases shelf.");
      }
      if (r.state !== "paid") {
        throw new Error(
          r.state === "pending"
            ? "Payment isn't confirmed yet. If you were charged, check again shortly before retrying."
            : "This payment needs review. Contact BookVault with your Paystack receipt.",
        );
      }
      await loadBooks();
      if (currentUser?.id !== uid || selectedBook !== book || !els.bookModal.open) return;
      if (!books.find((b) => b.id === book.id)?.can_access) {
        throw new Error("Payment verified. Refresh Purchases to load your book.");
      }
      await openBook(book.id);
      showMessage($("downloadMessage"), "Payment verified. Your book is in Purchases.", "success");
    } catch (e) {
      if (currentUser?.id === uid && selectedBook === book) {
        showMessage($("downloadMessage"), e.message, "error");
      }
    } finally {
      setBusy(btn, false);
    }
  }
  async function resumePurchase() {
    const id = requestedBook || (returnRef && callback.searchParams.get("book"));
    if (!id) return false;
    if (!currentUser) {
      requestedBook = id;
      openAuth();
      showMessage(els.authMessage, "Sign in with the account used at checkout.");
      return true;
    }
    requestedBook = null;
    const ref = returnRef;
    returnRef = null;
    const book = books.find((b) => b.id === id);
    if (!book) {
      toast("Open your Purchases shelf to check this title.", "error");
      return true;
    }
    await openBook(id);
    if (ref) await checkPayment(book, ref);
    return true;
  }
  function clearFinance() {
    panelVersion++;
    $("financeBody").replaceChildren();
    $("financeTitle").textContent = "";
    financeNote("");
  }
  function displayView() {
    if ((view === "wallet" && !owner()) || (view === "queue" && !rights.reviewer)) view = "store";
    $("walletTab").hidden = !owner();
    $("queueTab").hidden = !rights.reviewer;
    $("queueCount").textContent = rights.reviewer && rights.pending ? rights.pending : "";
    $("workspaceTabs").hidden = !owner() && !rights.reviewer;
    $("testNotice").hidden = rights.mode !== "test";
    $("storeView").hidden = view !== "store";
    $("financeView").hidden = view === "store";
    els.tenantSwitcherWrap.hidden = view === "queue" || tenantMemberships.length < 2;
    document.querySelectorAll("[data-view]").forEach((btn) =>
      btn.setAttribute("aria-pressed", String(view === btn.dataset.view))
    );
  }
  function changeView(next) {
    clearFinance();
    view = next;
    offset = 0;
    closed = false;
    displayView();
    if (view !== "store") loadFinance();
  }
  const badge = (status) =>
    `<span class="money-badge" data-status="${escapeHtml(status)}">${escapeHtml(status)}</span>`;
  const blank = (text) => `<p class="muted">${text}</p>`;
  function requestRow(row, review = false) {
    const open = review && ["pending", "processing"].includes(row.state);
    return `<article class="money-card" data-request="${escapeHtml(row.id)}">
      <div class="money-row"><strong>${money(row.amount)}</strong>${badge(row.state)}</div>
      ${
      review
        ? `<strong>${escapeHtml(row.name)} · /${escapeHtml(row.slug)}</strong><small>Store ID · ${
          escapeHtml(row.tenant)
        }</small>`
        : ""
    }
      <small>${fmtDate(row.created_at)} · ${escapeHtml(row.bank)} · •••• ${escapeHtml(row.last4)}</small>
      <small>Request ID · ${escapeHtml(row.id)}</small>
      ${row.reason ? `<p>Reason · ${escapeHtml(row.reason)}</p>` : ""}
      ${row.payment_ref ? `<p>Transfer reference · ${escapeHtml(row.payment_ref)}</p>` : ""}
      ${
      open
        ? `<div class="money-actions">
      ${
          row.blocked
            ? "<strong>Reconcile held earnings before paying.</strong>"
            : row.state === "pending"
            ? '<button class="button button-primary button-small" data-to="processing">Start review</button>'
            : '<button class="button button-quiet button-small" data-to="details">Show bank details</button><button class="button button-primary button-small" data-to="paid">Record paid transfer</button>'
        }
      <button class="button button-quiet button-small danger" data-to="rejected">Reject</button>
      </div><div class="recipient"></div>`
        : ""
    }
    </article>`;
  }
  const withdrawalFields = `<form id="withdrawForm" class="money-card" autocomplete="off" hidden>
    <h4>Request a withdrawal</h4>
    <p>Use your own Nigerian bank details. The designated BookVault reviewer checks the account before paying. Never enter a PIN or OTP.</p>
    <div class="payout-fields">
      <label class="field-label">Amount in naira<input class="form-input" name="amount" inputmode="decimal" required placeholder="0.00"></label>
      <label class="field-label">Bank<input class="form-input" name="bank" minlength="2" maxlength="80" required></label>
      <label class="field-label">Account name<input class="form-input" name="beneficiary" minlength="2" maxlength="120" required></label>
      <label class="field-label">Account number<input class="form-input" name="account" inputmode="numeric" maxlength="10" pattern="[0-9]{10}" required></label>
    </div>
    <div class="money-actions"><button class="button button-primary button-small" type="submit">Send request</button>
    <button class="button button-quiet button-small" type="button" id="withdrawCancel">Cancel</button></div>
    <p role="status" class="form-message" id="requestStatus"></p>
  </form>`;
  function showWallet(data, version, tenant) {
    const t = data.totals;
    const stats = [
      ["Gross sales", t.gross],
      ["Paystack fees", t.fees],
      ["BookVault · 5%", t.commission],
      ["Net earnings", t.earned],
      ["On hold", t.held],
      ["Requested", t.reserved],
      ["Withdrawn", t.paid],
    ];
    const sales = data.sales.map((x) =>
      `<article class="money-card"><div class="money-row"><strong>${escapeHtml(x.title)}</strong>${
        badge(x.status)
      }</div>
      <small>${fmtDate(x.verified_at)}</small>
      <p>Sale ${money(x.gross)} · Paystack ${money(x.fee)} · BookVault ${money(x.commission)}</p>
      <strong>${x.status === "Reversed" ? "Reversed" : "Publisher share"} · ${
        money(x.net)
      }</strong></article>`
    ).join("");
    const canRequest = rights.enabled && !rights.reviewer && t.available > 0;
    $("financeBody").innerHTML = `<div class="money-hero">
      <span>Available to request</span><strong>${money(Math.max(t.available, 0))}</strong>
      <small>Sales are collected by BookVault. This wallet tracks earnings and withdrawal requests only.</small><br>
      <button class="button button-small" id="withdrawToggle" ${
      canRequest ? "" : "disabled"
    }>Request withdrawal</button></div>
      ${!rights.enabled ? blank("Withdrawals are paused until the payment account is enabled.") : ""}
      ${rights.reviewer ? blank("Use separate accounts for publishing and reviewing withdrawals.") : ""}
      ${
      t.available < 0
        ? `<p class="notice">Shortfall of ${
          money(-t.available)
        } after holds or reversals. Requests are paused.</p>`
        : ""
    }
      ${withdrawalFields}
      <div class="money-metrics">${
      stats.map(([k, v]) => `<div><span>${k}</span><strong>${money(v)}</strong></div>`).join("")
    }</div>
      <p>BookVault deducts 5% after Paystack’s verified fee, rounded to the nearest kobo. Held earnings and open requests reduce what you can request.</p>
      <h4>Withdrawal history</h4>${
      data.requests.map((row) => requestRow(row)).join("") || blank("No withdrawals on this page.")
    }
      <h4>Sales</h4>${sales || blank("No verified sales on this page.")}`;
    const form = $("withdrawForm");
    $("withdrawToggle").onclick = () => {
      form.hidden = false;
      form.elements.amount.focus();
    };
    $("withdrawCancel").onclick = () => {
      form.reset();
      form.hidden = true;
    };
    let requestId = crypto.randomUUID();
    form.addEventListener("input", () => {
      requestId = crypto.randomUUID();
    });
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const fields = new FormData(form);
      const amount = parseAmount(fields.get("amount").trim());
      const status = $("requestStatus"), btn = form.querySelector('[type="submit"]');
      if (!amount || amount > t.available) {
        return showMessage(status, "Enter an available amount with up to two decimal places.", "error");
      }
      if (
        !confirm(
          `Request ${money(amount)} from ${activeTenant.name} to ${fields.get("bank")} ending ${
            fields.get("account").slice(-4)
          }?`,
        )
      ) return;
      setBusy(btn, true, "Sending…");
      try {
        await rpc("bv_request", {
          p_tenant: tenant,
          p_id: requestId,
          p_amount: amount,
          p_bank: fields.get("bank"),
          p_name: fields.get("beneficiary"),
          p_account: fields.get("account"),
        });
        if (panelVersion === version) {
          form.reset();
          offset = 0;
          await loadFinance("Request sent to the BookVault reviewer.");
        }
      } catch (e) {
        if (panelVersion === version) {
          showMessage(status, e.message + " Check withdrawal history before retrying.", "error");
        }
      } finally {
        setBusy(btn, false);
      }
    };
  }
  function showQueue(data, version) {
    $("financeBody").innerHTML =
      `<p>Verify the sale, settlement and beneficiary independently. Send the transfer manually once, then record the bank reference. These controls never send money.</p>
      <div class="money-actions"><button id="queueOpen" class="button button-small ${
        !closed ? "button-primary" : "button-quiet"
      }">Open requests</button>
      <button id="queueHistory" class="button button-small ${
        closed ? "button-primary" : "button-quiet"
      }">History</button></div>
      ${data.requests.map((r) => requestRow(r, true)).join("") || blank("No requests on this page.")}
      ${
        data.issues.length
          ? `<h4>Payments needing reconciliation</h4>${
            data.issues.map((x) =>
              `<p class="notice">${escapeHtml(x.issue)} · ${money(x.gross)} · ${escapeHtml(x.ref)}</p>`
            ).join("")
          }`
          : ""
      }`;
    $("queueOpen").onclick = () => {
      closed = false;
      offset = 0;
      loadFinance();
    };
    $("queueHistory").onclick = () => {
      closed = true;
      offset = 0;
      loadFinance();
    };
    document.querySelectorAll("[data-to]").forEach((btn) =>
      btn.onclick = async () => {
        const card = btn.closest("[data-request]");
        const row = data.requests.find((x) => x.id === card.dataset.request);
        const action = btn.dataset.to;
        const target = card.querySelector(".recipient");
        let note = "";
        if (action === "paid") {
          note = prompt("Only after confirming the transfer succeeded, enter the unique bank reference.");
          if (!note?.trim()) return;
          if (
            !confirm(
              `Confirm you already transferred ${
                money(row.amount)
              } to ${row.bank} ending ${row.last4}. This closes the request.`,
            )
          ) return;
        } else if (action === "rejected") {
          note = prompt("Confirm no payout was made. Enter the reason to show the publisher.");
          if (!note?.trim()) return;
        }
        if (action === "details" && target.hasChildNodes()) {
          target.replaceChildren();
          target.className = "recipient";
          btn.textContent = "Show bank details";
          return;
        }
        card.querySelectorAll("button").forEach((b) => b.disabled = true);
        try {
          if (action === "details") {
            const dest = await rpc("bv_destination", { p_id: row.id });
            if (panelVersion !== version) return;
            if (!dest) throw new Error("No active destination. Refresh the queue.");
            target.className = "recipient bank-preview";
            target.textContent = [dest.bank, dest.name, dest.account].join(" · ");
            btn.textContent = "Hide bank details";
            return;
          }
          await rpc("bv_review", { p_id: row.id, p_from: row.state, p_to: action, p_note: note });
          if (panelVersion === version) {
            await loadFinance(
              action === "processing"
                ? "Review started. Check the destination before making a manual payment."
                : "Request updated.",
            );
          }
        } catch (e) {
          if (panelVersion === version) {
            target.textContent = e.message;
            target.setAttribute("role", "alert");
          }
        } finally {
          card.querySelectorAll("button").forEach((b) => b.disabled = false);
        }
      }
    );
  }
  async function loadFinance(message = "") {
    clearFinance();
    const version = panelVersion, tenant = activeTenantId, uid = currentUser?.id;
    const stale = () => version !== panelVersion || tenant !== activeTenantId || uid !== currentUser?.id;
    if (view === "store" || !uid || !els.adminModal.open) return;
    financeNote("Loading…");
    try {
      const access = await rpc("bv_access");
      if (stale()) return;
      rights = access;
      displayView();
      if (rights.reviewer) {
        els.authButton.textContent = rights.pending ? "Withdrawals (" + rights.pending + ")" : "Withdrawals";
      }
      if (view === "store") return;
      const wallet = view === "wallet";
      $("financeTitle").textContent = wallet
        ? `Publisher wallet · ${activeTenant.name}`
        : "Withdrawal requests";
      const data = wallet
        ? await rpc("bv_wallet", { p_tenant: tenant, p_offset: offset })
        : await rpc("bv_queue", { p_closed: closed, p_offset: offset });
      if (stale()) return;
      if (wallet) showWallet(data, version, tenant);
      else showQueue(data, version);
      if (offset || data.requests.length === 20 || (data.sales || data.issues).length === 20) {
        $("financeBody").insertAdjacentHTML(
          "beforeend",
          `<div class="money-actions"><button id="pageBack" class="button button-small button-quiet" ${
            !offset ? "disabled" : ""
          }>Newer</button><span>Page ${
            1 + offset / 20
          }</span><button id="pageMore" class="button button-small button-quiet" ${
            Math.max(data.requests.length, (data.sales || data.issues).length) < 20 ? "disabled" : ""
          }>More</button></div>`,
        );
        $("pageBack").onclick = () => {
          offset = Math.max(0, offset - 20);
          loadFinance();
        };
        $("pageMore").onclick = () => {
          offset += 20;
          loadFinance();
        };
      }
      financeNote(message, "success");
    } catch (e) {
      if (!stale()) financeNote(e.message, "error");
    }
  }

  const palette = [
    ["#7566c6", "#2b244e"],
    ["#b67b5f", "#4c302b"],
    ["#4b8c87", "#173c45"],
    ["#a77eac", "#3f2b59"],
    ["#bd9d59", "#4d3a26"],
    ["#577fa6", "#202f52"],
  ];
  const escapeHtml = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char]);
  const safeFileName = (name) => String(name || "book").replace(/[^\w.\-]+/g, "_").slice(0, 100);
  const fmtNumber = (n) => new Intl.NumberFormat().format(Number(n) || 0);
  const fmtDate = (value) =>
    value
      ? new Date(value).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
      : "—";
  const fmtSize = (bytes) => {
    if (!Number.isFinite(Number(bytes))) return "";
    const n = Number(bytes);
    return n < 1024 * 1024
      ? `${Math.max(1, Math.round(n / 1024))} KB`
      : `${(n / (1024 * 1024)).toFixed(1)} MB`;
  };
  const showMessage = (node, message, type = "") => {
    if (!node) return;
    node.textContent = message || "";
    node.className = "form-message" + (type ? ` ${type}` : "");
  };
  const toast = (message, type = "") => {
    const item = document.createElement("div");
    item.className = `toast ${type}`.trim();
    item.textContent = message;
    els.toastRegion.appendChild(item);
    window.setTimeout(() => item.remove(), 4200);
  };
  const setBusy = (button, isBusy, busyText = "Please wait…", normalText = "Continue") => {
    if (!button) return;
    if (isBusy) {
      button.dataset.originalText = button.textContent;
      button.textContent = busyText;
      button.disabled = true;
    } else {
      button.textContent = button.dataset.originalText || normalText;
      button.disabled = false;
      delete button.dataset.originalText;
    }
  };
  const activeMembership = () => tenantMemberships.find((item) => item.id === activeTenantId) || null;
  const isAdmin = () =>
    Boolean(activeTenantId && (profile?.is_admin || ["owner", "admin"].includes(activeMembership()?.role)));
  const ensureConfigured = () => {
    if (!configured || !supabase) {
      toast("BookVault is not connected yet. Add your Supabase URL and anon key to script.js.", "error");
      return false;
    }
    return true;
  };
  const coverMarkup = (book, extraClass = "") => {
    const index =
      [...String(book.id || book.title || "x")].reduce((sum, char) => sum + char.charCodeAt(0), 0) %
      palette.length;
    const [a, b] = palette[index];
    const cover = book.cover_url
      ? `<img src="${escapeHtml(book.cover_url)}" alt="Cover of ${
        escapeHtml(book.title)
      }" loading="lazy" referrerpolicy="no-referrer">`
      : "";
    return `<div class="cover-placeholder" style="--cover-a:${a};--cover-b:${b}"><span class="cover-mini">BOOKVAULT EDITION</span><span class="cover-big">${
      escapeHtml(book.title || "Untitled")
    }</span><span class="cover-small">${
      escapeHtml(book.author || "A BOOK FOR THE CURIOUS")
    }</span></div>${cover}`;
  };

  function bookCardMarkup(book) {
    const rating = Number(book.rating_average || 0);
    return `<article class="book-card" tabindex="0" role="button" data-book-id="${
      escapeHtml(book.id)
    }" aria-label="View ${escapeHtml(book.title)}">
      <div class="book-card-cover">${coverMarkup(book)}<span class="format-pill">${
      escapeHtml((book.formats || []).join(" · ") || "DIGITAL")
    }</span></div>
      <h3>${escapeHtml(book.title)}</h3><p class="book-author">${
      escapeHtml(book.author || "Author not listed")
    }</p>
      <div class="book-card-rating">${rating ? `★ ${rating.toFixed(1)}` : "New"}<span>${
      fmtNumber(book.review_count || 0)
    } reviews</span></div>
      <div class="book-card-bottom"><span class="book-card-category">${
      escapeHtml(book.category || "General")
    }</span><span class="download-count">${
      book.is_paid ? `₦${fmtNumber(book.price_ngn)}` : "Free"
    }</span></div>
      ${book.tenant_name ? `<p class="form-hint">${escapeHtml(book.tenant_name)}</p>` : ""}
    </article>`;
  }

  function bindBookCards(container) {
    container.querySelectorAll("[data-book-id]").forEach((card) => {
      const open = () => openBook(card.dataset.bookId);
      card.addEventListener("click", open);
      card.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      });
    });
  }

  function renderBooks() {
    if (!els.bookGrid) return;
    const query = els.search.value.trim().toLowerCase();
    const category = els.category.value;
    const sort = els.sort.value;
    let list = books.filter((book) => {
      if (book.is_published === false) return false;
      const haystack = `${book.title || ""} ${book.author || ""} ${book.category || ""} ${
        book.description || ""
      } ${book.isbn || ""}`.toLowerCase();
      return (!query || haystack.includes(query)) && (!category || book.category === category);
    });
    if (sort === "title") list.sort((a, b) => (a.title || "").localeCompare(b.title || ""));
    else if (sort === "popular") list.sort((a, b) => (b.download_count || 0) - (a.download_count || 0));
    else if (sort === "rating") list.sort((a, b) => (b.rating_average || 0) - (a.rating_average || 0));
    else list.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    els.bookCount.textContent = `${fmtNumber(list.length)} ${list.length === 1 ? "book" : "books"}`;
    els.bookGrid.innerHTML = list.map(bookCardMarkup).join("");
    els.empty.hidden = list.length > 0;
    els.bookGrid.hidden = list.length === 0;
    bindBookCards(els.bookGrid);
    renderRecommendations();
  }

  function renderRecommendations() {
    const grid = $("recommendationGrid");
    if (!grid) return;
    if (!books.length) {
      grid.replaceChildren();
      return;
    }
    const favCategories = books.filter((book) => favoriteIds.has(book.id)).map((book) => book.category)
      .filter(Boolean);
    const preferred = favCategories.length ? favCategories[0] : null;
    let list = books.filter((book) => book.is_published !== false && !favoriteIds.has(book.id));
    if (preferred) {
      const matching = list.filter((book) => book.category === preferred);
      if (matching.length) {
        list = matching;
        $("recommendationIntro").textContent = `More from ${preferred}, based on your saved books.`;
      } else $("recommendationIntro").textContent = "Popular books from across the collection.";
    } else {$("recommendationIntro").textContent =
        "Popular books from across the collection. Save a book to personalise these picks.";}
    list.sort((a, b) =>
      (Number(b.download_count || 0) + Number(b.rating_average || 0) * 2) -
      (Number(a.download_count || 0) + Number(a.rating_average || 0) * 2)
    );
    grid.innerHTML = list.slice(0, 5).map(bookCardMarkup).join("") ||
      `<p class="muted">Every book is on your favourites list. Browse the full collection for more.</p>`;
    bindBookCards(grid);
  }

  async function loadBooks() {
    const epoch = ++catalogueVersion;
    if (!configured || !supabase) {
      els.setupNotice.hidden = false;
      els.bookCount.textContent = "Setup required";
      els.bookGrid.innerHTML =
        `<div class="loading-state"><p>Connect Supabase to load the live book collection.</p></div>`;
      return;
    }
    els.setupNotice.hidden = true;
    els.bookGrid.innerHTML =
      `<div class="loading-state"><span class="spinner"></span><p>Opening the library…</p></div>`;
    try {
      // This view exposes published metadata and aggregate counts only.
      // Continue beyond the PostgREST row limit so older purchases remain reachable.
      const data = [];
      let rows;
      do {
        const page = await supabase.from("public_books").select("*").order("created_at", { ascending: false })
          .order("id", { ascending: true }).range(data.length, data.length + 499);
        if (page.error) throw page.error;
        if (epoch !== catalogueVersion) return;
        rows = page.data || [];
        data.push(...rows);
      } while (rows.length === 500);
      if (epoch !== catalogueVersion) return;
      books = (data || []).map((book) => ({
        ...book,
        cover_url: book.cover_path
          ? supabase.storage.from(COVER_BUCKET).getPublicUrl(book.cover_path).data.publicUrl
          : null,
        formats: book.formats || [],
      }));
      fillCategories();
      renderBooks();
      renderPersonalShelf();
      const sharedBookId = new URLSearchParams(window.location.search).get("book");
      if (
        !returnRef && !requestedBook && !sharedLinkHandled && sharedBookId &&
        books.some((book) => book.id === sharedBookId)
      ) {
        sharedLinkHandled = true;
        openBook(sharedBookId);
      }
    } catch (error) {
      if (epoch !== catalogueVersion) return;
      console.error("BookVault loadBooks:", error);
      els.bookGrid.innerHTML =
        `<div class="loading-state"><p>We couldn't load the library. Check your Supabase setup and SQL policies, then refresh.</p></div>`;
      els.bookCount.textContent = "Library unavailable";
    }
  }

  function fillCategories() {
    const previous = els.category.value;
    const categories = [
      ...new Set(books.filter((b) => b.is_published !== false).map((book) => book.category).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b));
    els.category.innerHTML = `<option value="">All categories</option>` +
      categories.map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`)
        .join("");
    if (categories.includes(previous)) els.category.value = previous;
  }

  async function openBook(id) {
    const book = books.find((item) => item.id === id);
    if (!book) return;
    selectedBook = book;
    $("detailCover").innerHTML = coverMarkup(book);
    $("detailCategory").textContent = book.category || "BOOK DETAILS";
    $("bookModalTitle").textContent = book.title;
    $("detailAuthor").textContent = book.author ? `By ${book.author}` : "Author not listed";
    $("detailDescription").textContent = book.description || "No description has been added yet.";
    $("detailMeta").innerHTML = `<span>${
      escapeHtml((book.formats || []).join(" · ") || "Digital book")
    }</span><span>${escapeHtml(fmtSize(book.file_size))}</span><span>${
      fmtNumber(book.download_count)
    } downloads</span><span>${book.is_paid ? `Paid · ₦${fmtNumber(book.price_ngn)}` : "Free"}</span>${
      book.tenant_name ? `<span>Store: ${escapeHtml(book.tenant_name)}</span>` : ""
    }${book.isbn ? `<span>ISBN ${escapeHtml(book.isbn)}</span>` : ""}`;
    $("favoriteBookBtn").textContent = favoriteIds.has(book.id)
      ? "Remove from favourites"
      : "Save to favourites";
    $("ratingSummary").textContent = Number(book.review_count || 0)
      ? `★ ${Number(book.rating_average || 0).toFixed(1)} / 5 · ${
        fmtNumber(book.review_count)
      } reader review${Number(book.review_count) === 1 ? "" : "s"}`
      : "No reviews yet — be the first to review this book.";
    showMessage($("downloadMessage"), "");
    const actions = $("formatActions");
    actions.innerHTML = "";
    const canAccess = !book.is_paid || Boolean(book.can_access);
    $("readBookBtn").hidden = !canAccess;
    if (!canAccess) {
      checkoutButtons(book, actions);
    } else {
      (book.formats || []).forEach((format) => {
        const button = document.createElement("button");
        button.className = "button button-primary";
        button.type = "button";
        button.textContent = `Download ${format}`;
        button.addEventListener("click", () => downloadBook(book, format, button));
        actions.appendChild(button);
      });
      if (!(book.formats || []).length) {
        actions.innerHTML = `<p class="muted">No downloadable formats are available.</p>`;
      }
    }
    if (!els.bookModal.open) els.bookModal.showModal();
    await loadReviews(book);
  }

  async function toggleFavorite() {
    if (!selectedBook) return;
    if (!currentUser) {
      openAuth("signin");
      showMessage(els.authMessage, "Sign in to save books to your favourites.");
      return;
    }
    const bookId = selectedBook.id;
    try {
      if (favoriteIds.has(bookId)) {
        const { error } = await supabase.from("book_favorites").delete().eq("user_id", currentUser.id).eq(
          "book_id",
          bookId,
        );
        if (error) throw error;
        favoriteIds.delete(bookId);
        toast("Removed from your favourites.");
      } else {
        const { error } = await supabase.from("book_favorites").upsert({
          user_id: currentUser.id,
          book_id: bookId,
        }, { onConflict: "user_id,book_id" });
        if (error) throw error;
        favoriteIds.add(bookId);
        toast("Saved to your bookshelf.");
      }
      $("favoriteBookBtn").textContent = favoriteIds.has(bookId)
        ? "Remove from favourites"
        : "Save to favourites";
      renderRecommendations();
      renderPersonalShelf();
    } catch (error) {
      toast(error.message || "Could not update favourites.", "error");
    }
  }

  async function shareBook() {
    if (!selectedBook) return;
    const url = new URL(window.location.pathname, window.location.origin);
    url.searchParams.set("book", selectedBook.id);
    url.hash = "library";
    const shareData = {
      title: selectedBook.title,
      text: `Discover ${selectedBook.title} on BookVault`,
      url: url.toString(),
    };
    try {
      if (navigator.share) await navigator.share(shareData);
      else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url.toString());
        toast("Share link copied.");
      } else window.prompt("Copy this BookVault link", url.toString());
    } catch (error) {
      if (error?.name !== "AbortError") toast("Could not share this book on this device.", "error");
    }
  }

  async function loadReviews(book) {
    const list = $("reviewsList");
    list.innerHTML = `<p class="muted">Loading reader reviews…</p>`;
    if (!supabase) return;
    try {
      const { data, error } = await supabase.from("book_reviews").select(
        "id,user_id,reviewer_name,rating,review_text,created_at,is_approved",
      ).eq("book_id", book.id).order("created_at", { ascending: false }).limit(30);
      if (error) throw error;
      if (selectedBook !== book) return;
      const reviews = data || [];
      list.innerHTML = reviews.length
        ? reviews.map((review) =>
          `<article class="review-item"><div class="review-head"><strong>${
            escapeHtml(review.reviewer_name || "Reader")
          }</strong><span>${"★".repeat(Number(review.rating))}${
            "☆".repeat(5 - Number(review.rating))
          }</span></div><p>${escapeHtml(review.review_text || "")}</p><small>${fmtDate(review.created_at)}${
            review.user_id === currentUser?.id ? " · Your review" : ""
          }</small></article>`
        ).join("")
        : `<p class="muted">No reviews yet. Share a helpful first impression.</p>`;
      const own = reviews.find((review) => review.user_id === currentUser?.id);
      if (own) {
        $("reviewRating").value = String(own.rating);
        $("reviewText").value = own.review_text || "";
        $("submitReviewBtn").textContent = "Update review";
      } else {
        $("reviewText").value = "";
        $("submitReviewBtn").textContent = "Post review";
      }
    } catch (error) {
      list.innerHTML = `<p class="muted">Reviews are unavailable. Run the BookVault V2 SQL migration.</p>`;
      console.warn("BookVault reviews:", error);
    }
  }

  async function submitReview(event) {
    event.preventDefault();
    if (!selectedBook) return;
    if (!currentUser) {
      openAuth("signin");
      showMessage($("reviewMessage"), "Sign in to post a review.", "error");
      return;
    }
    const name = currentUser.user_metadata?.display_name || currentUser.email?.split("@")[0] || "Reader";
    const payload = {
      book_id: selectedBook.id,
      user_id: currentUser.id,
      reviewer_name: String(name).slice(0, 80),
      rating: Number($("reviewRating").value),
      review_text: $("reviewText").value.trim(),
      is_approved: true,
      updated_at: new Date().toISOString(),
    };
    if (!payload.review_text) {
      return showMessage($("reviewMessage"), "Add a short review before posting.", "error");
    }
    setBusy($("submitReviewBtn"), true, "Posting…");
    try {
      const { error } = await supabase.from("book_reviews").upsert(payload, {
        onConflict: "book_id,user_id",
      });
      if (error) throw error;
      showMessage($("reviewMessage"), "Your review has been saved.", "success");
      await loadReviews(selectedBook);
      await loadBooks();
      const fresh = books.find((b) => b.id === selectedBook.id);
      if (fresh) {
        selectedBook = fresh;
        $("ratingSummary").textContent = `★ ${Number(fresh.rating_average || 0).toFixed(1)} / 5 · ${
          fmtNumber(fresh.review_count)
        } reader reviews`;
      }
    } catch (error) {
      showMessage($("reviewMessage"), error.message || "Could not save review.", "error");
    } finally {
      setBusy($("submitReviewBtn"), false);
    }
  }

  async function loadPersonalData() {
    const epoch = sessionVersion;
    favoriteIds = new Set();
    progressByBook = new Map();
    recentDownloads = [];
    $("myShelfButton").hidden = !currentUser;
    $("navShelfLink").hidden = !currentUser;
    $("mobileShelf").hidden = !currentUser;
    $("personalSection").hidden = !currentUser;
    if (!currentUser || !supabase) {
      renderPersonalShelf();
      renderRecommendations();
      return;
    }
    try {
      const [favRes, progressRes, downloadRes] = await Promise.all([
        supabase.from("book_favorites").select("book_id,created_at").eq("user_id", currentUser.id),
        supabase.from("reading_progress").select(
          "book_id,file_format,current_page,total_pages,progress_percent,epub_cfi,updated_at",
        ).eq("user_id", currentUser.id).order("updated_at", { ascending: false }),
        supabase.from("download_events").select("book_id,format,requested_at").eq("user_id", currentUser.id)
          .order("requested_at", { ascending: false }).limit(30),
      ]);
      if (epoch !== sessionVersion) return;
      if (favRes.error) throw favRes.error;
      if (progressRes.error) throw progressRes.error;
      if (downloadRes.error) throw downloadRes.error;
      favoriteIds = new Set((favRes.data || []).map((row) => row.book_id));
      progressByBook = new Map((progressRes.data || []).map((row) => [row.book_id, row]));
      recentDownloads = downloadRes.data || [];
    } catch (error) {
      console.warn("BookVault personal data:", error.message);
    }
    renderPersonalShelf();
    renderRecommendations();
  }

  function renderPersonalShelf() {
    const grid = $("personalGrid");
    if (!grid) return;
    $("personalSection").hidden = !currentUser;
    document.querySelectorAll("[data-shelf-tab]").forEach((button) =>
      button.classList.toggle("active", button.dataset.shelfTab === shelfTab)
    );
    if (!currentUser) {
      grid.innerHTML = `<p class="muted">Sign in to build your personal bookshelf.</p>`;
      return;
    }
    if (shelfTab === "purchases") {
      const purchases = books.filter((book) => book.purchased);
      grid.innerHTML = purchases.length
        ? purchases.map(bookCardMarkup).join("")
        : '<div class="shelf-empty"><h3>No purchases yet</h3><p>Books you buy will appear here after payment verification.</p></div>';
      bindBookCards(grid);
    } else if (shelfTab === "favorites") {
      const list = books.filter((book) => favoriteIds.has(book.id));
      grid.innerHTML = list.length
        ? list.map(bookCardMarkup).join("")
        : `<div class="shelf-empty"><h3>Your favourites start here.</h3><p>Open any book and save it to revisit it later.</p></div>`;
      bindBookCards(grid);
    } else if (shelfTab === "progress") {
      const list = [...progressByBook.values()].sort((a, b) =>
        new Date(b.updated_at) - new Date(a.updated_at)
      ).map((progress) => ({ book: books.find((book) => book.id === progress.book_id), progress })).filter(
        (row) => row.book,
      );
      grid.innerHTML = list.length
        ? list.map(({ book, progress }) =>
          `<article class="progress-book"><button class="progress-book-open" data-book-id="${
            escapeHtml(book.id)
          }"><span>${escapeHtml(book.title)}</span><small>${escapeHtml(progress.file_format)} · ${
            Math.round(Number(progress.progress_percent) || 0)
          }% complete</small><span class="progress-track"><i style="width:${
            Math.max(0, Math.min(100, Number(progress.progress_percent) || 0))
          }%"></i></span></button><button class="button button-quiet button-small" data-resume="${
            escapeHtml(book.id)
          }">Resume</button></article>`
        ).join("")
        : `<div class="shelf-empty"><h3>No reading progress yet.</h3><p>Open a PDF or EPUB in the built-in reader to track your place.</p></div>`;
      grid.querySelectorAll("[data-book-id]").forEach((button) =>
        button.addEventListener("click", () => openBook(button.dataset.bookId))
      );
      grid.querySelectorAll("[data-resume]").forEach((button) =>
        button.addEventListener("click", () => {
          const book = books.find((b) => b.id === button.dataset.resume);
          if (book) openReader(book);
        })
      );
    } else {
      const list = recentDownloads.map((row) => ({
        ...row,
        book: books.find((book) => book.id === row.book_id),
      }));
      grid.innerHTML = list.length
        ? `<div class="history-list">${
          list.map((row) =>
            `<article class="history-item"><div><strong>${
              escapeHtml(row.book?.title || "Book no longer available")
            }</strong><small>${escapeHtml(row.format)} · ${fmtDate(row.requested_at)}</small></div>${
              row.book
                ? `<button class="button button-quiet button-small" data-history-book="${
                  escapeHtml(row.book.id)
                }">View book</button>`
                : ""
            }</article>`
          ).join("")
        }</div>`
        : `<div class="shelf-empty"><h3>No downloads yet.</h3><p>Your signed-in download requests will appear here.</p></div>`;
      grid.querySelectorAll("[data-history-book]").forEach((button) =>
        button.addEventListener("click", () => openBook(button.dataset.historyBook))
      );
    }
  }

  async function saveReadingProgress(details) {
    if (!currentUser || !readerBook || !supabase) return;
    const payload = {
      user_id: currentUser.id,
      book_id: readerBook.id,
      file_format: readerBook.file_format || (readerBook.formats || [])[0] || "PDF",
      current_page: Math.max(1, Number(details.current_page) || 1),
      total_pages: details.total_pages ? Math.max(1, Number(details.total_pages)) : null,
      progress_percent: Math.max(0, Math.min(100, Number(details.progress_percent) || 0)),
      epub_cfi: details.epub_cfi || null,
      updated_at: new Date().toISOString(),
    };
    progressByBook.set(readerBook.id, payload);
    renderPersonalShelf();
    clearTimeout(readerSaveTimer);
    readerSaveTimer = setTimeout(async () => {
      const { error } = await supabase.from("reading_progress").upsert(payload, {
        onConflict: "user_id,book_id",
      });
      if (error) console.warn("Could not save reading progress:", error.message);
    }, 500);
  }

  async function openReader(book) {
    if (!ensureConfigured()) return;
    if (!currentUser) {
      openAuth("signin");
      showMessage(els.authMessage, "Sign in to read books in your browser.");
      return;
    }
    const format = (book.formats || [book.file_format]).find((value) => value === "PDF" || value === "EPUB");
    if (!format) return toast("This book has no supported format.", "error");
    try {
      const { data, error } = await supabase.rpc("get_book_file_for_reading", { p_book_id: book.id });
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : data;
      if (!result?.storage_path) throw new Error("This book is not available for reading.");
      const { data: signed, error: signError } = await supabase.storage.from(BOOK_BUCKET).createSignedUrl(
        result.storage_path,
        3600,
      );
      if (signError) throw signError;
      readerBook = { ...book, file_format: result.file_format };
      readerSignedUrl = signed.signedUrl;
      if (epubBook) {
        try {
          epubBook.destroy();
        } catch {}
        epubBook = null;
        epubRendition = null;
      }
      pdfDocument = null;
      pdfPage = 1;
      $("readerTitle").textContent = book.title;
      $("readerStatus").textContent = "Your progress saves to your account.";
      showMessage($("readerMessage"), "");
      $("pdfReaderPane").hidden = result.file_format !== "PDF";
      $("epubReaderPane").hidden = result.file_format !== "EPUB";
      $("readerPageLabel").textContent = "Loading…";
      $("readerProgressBar").style.width = "0%";
      if (!$("readerModal").open) $("readerModal").showModal();
      const saved = progressByBook.get(book.id);
      if (result.file_format === "PDF") {
        if (!window.pdfjsLib) {
          throw new Error("PDF reader library did not load. Check your internet connection and refresh.");
        }
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
        pdfDocument = await window.pdfjsLib.getDocument({ url: readerSignedUrl, isEvalSupported: false })
          .promise;
        pdfPage = Math.min(Number(saved?.current_page) || 1, pdfDocument.numPages);
        $("readerPrevBtn").hidden = false;
        $("readerNextBtn").hidden = false;
        await renderPdfPage();
      } else {
        if (!window.ePub) {
          throw new Error("EPUB reader library did not load. Check your internet connection and refresh.");
        }
        epubBook = window.ePub(readerSignedUrl, { openAs: "epub" });
        epubRendition = epubBook.renderTo("epubReaderPane", {
          allowScriptedContent: false,
          width: "100%",
          height: "68vh",
          spread: "none",
          flow: "paginated",
        });
        await epubBook.ready;
        await epubRendition.display(saved?.epub_cfi || undefined);
        $("readerPageLabel").textContent = "EPUB";
        epubRendition.on("relocated", (location) => {
          const percent = Number(location?.start?.percentage || 0) * 100;
          $("readerProgressBar").style.width = `${percent}%`;
          saveReadingProgress({
            current_page: Math.max(1, Math.round(percent) || 1),
            total_pages: 100,
            progress_percent: percent,
            epub_cfi: location?.start?.cfi || null,
          });
        });
        $("readerPrevBtn").hidden = false;
        $("readerNextBtn").hidden = false;
      }
      els.bookModal.close();
    } catch (error) {
      console.error("BookVault reader:", error);
      showMessage($("readerMessage"), error.message || "Could not open this book.", "error");
      if (!$("readerModal").open) $("readerModal").showModal();
    }
  }

  async function renderPdfPage() {
    if (!pdfDocument) return;
    try {
      const page = await pdfDocument.getPage(pdfPage);
      const base = page.getViewport({ scale: 1 });
      const maxWidth = Math.min(window.innerWidth - 54, 1000);
      const scale = Math.min(1.8, maxWidth / base.width);
      const viewport = page.getViewport({ scale: Math.max(.6, scale) });
      const canvas = $("pdfCanvas");
      const context = canvas.getContext("2d");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: context, viewport }).promise;
      $("readerPageLabel").textContent = `Page ${pdfPage} of ${pdfDocument.numPages}`;
      $("readerPrevBtn").disabled = pdfPage <= 1;
      $("readerNextBtn").disabled = pdfPage >= pdfDocument.numPages;
      const percent = (pdfPage / pdfDocument.numPages) * 100;
      $("readerProgressBar").style.width = `${percent}%`;
      saveReadingProgress({
        current_page: pdfPage,
        total_pages: pdfDocument.numPages,
        progress_percent: percent,
      });
    } catch (error) {
      if (error?.name !== "RenderingCancelledException") {
        showMessage($("readerMessage"), error.message || "Could not render this PDF page.", "error");
      }
    }
  }

  function closeReader() {
    if (epubBook) {
      try {
        epubBook.destroy();
      } catch {}
    }
    epubBook = null;
    epubRendition = null;
    pdfDocument = null;
    readerBook = null;
    readerSignedUrl = null;
    $("epubReaderPane").innerHTML = "";
    $("pdfCanvas").getContext("2d").clearRect(0, 0, $("pdfCanvas").width, $("pdfCanvas").height);
  }

  async function downloadBook(book, format, button) {
    if (!ensureConfigured()) return;
    if (!currentUser) {
      els.bookModal.close();
      openAuth("signin");
      showMessage(els.authMessage, "Sign in to download this book.", "");
      return;
    }
    if (busy) return;
    busy = true;
    setBusy(button, true, "Preparing…");
    showMessage($("downloadMessage"), "Preparing your secure download…");
    try {
      // RPC records the authenticated download event and returns the private storage path.
      // It does not accept arbitrary book IDs or file paths from the browser.
      const { data, error } = await supabase.rpc("request_book_download", {
        p_book_id: book.id,
        p_format: format,
      });
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : data;
      if (!result?.storage_path) throw new Error("This book format is not available.");
      const { data: signed, error: signError } = await supabase.storage.from(BOOK_BUCKET)
        .createSignedUrl(result.storage_path, 120, {
          download: safeFileName(`${book.title}.${format.toLowerCase()}`),
        });
      if (signError) throw signError;
      if (!signed?.signedUrl) throw new Error("Could not create a secure download link.");
      // A signed URL is short-lived. The counter records a request, not proof the file was fully saved.
      const link = document.createElement("a");
      link.href = signed.signedUrl;
      link.download = safeFileName(`${book.title}.${format.toLowerCase()}`);
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
      showMessage(
        $("downloadMessage"),
        "Your download is starting. Check your browser's Downloads folder.",
        "success",
      );
      book.download_count = Number(book.download_count || 0) + 1;
      const matching = books.find((item) => item.id === book.id);
      if (matching) matching.download_count = book.download_count;
      renderBooks();
      $("detailMeta").innerHTML = `<span>${escapeHtml((book.formats || []).join(" · "))}</span><span>${
        escapeHtml(fmtSize(book.file_size))
      }</span><span>${fmtNumber(book.download_count)} downloads</span>`;
      await loadPersonalData();
    } catch (error) {
      console.error("BookVault download:", error);
      const message = error?.message || "Download failed. Please try again.";
      showMessage($("downloadMessage"), message, "error");
      if (/JWT|session|auth|sign in/i.test(message)) {
        toast("Your session may have expired. Please sign in again.", "error");
      }
    } finally {
      busy = false;
      setBusy(button, false);
    }
  }

  function openAuth(mode = "signin") {
    authMode = mode;
    updateAuthMode();
    showMessage(els.authMessage, "");
    if (!els.authModal.open) els.authModal.showModal();
  }

  function updateAuthMode() {
    document.querySelectorAll("[data-auth-mode]").forEach((button) =>
      button.classList.toggle("active", button.dataset.authMode === authMode)
    );
    const signup = authMode === "signup";
    els.authTitle.innerHTML = signup ? "Join the <em>readers.</em>" : "Welcome <em>back.</em>";
    els.authIntro.textContent = signup
      ? "Create a free account to download books and keep track of your library."
      : "Sign in to download books and keep track of your reading.";
    els.authHint.textContent = signup
      ? "Use at least 8 characters. Check your email if confirmation is enabled."
      : "Use your BookVault account details.";
    els.authPassword.autocomplete = signup ? "new-password" : "current-password";
    els.authSubmit.innerHTML = signup ? "Create account <span>→</span>" : "Sign in <span>→</span>";
  }

  async function handleAuth(event) {
    event.preventDefault();
    if (!ensureConfigured()) return;
    const email = els.authEmail.value.trim();
    const password = els.authPassword.value;
    setBusy(els.authSubmit, true, authMode === "signup" ? "Creating…" : "Signing in…");
    showMessage(els.authMessage, "");
    try {
      if (authMode === "signup") {
        const { data, error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        if (data.session) {
          toast("Account created. Welcome to BookVault.");
          els.authModal.close();
          await refreshSession(data.session);
          await loadBooks();
          await resumePurchase();
        } else {
          showMessage(
            els.authMessage,
            "Account created. Check your email to confirm your address, then sign in.",
            "success",
          );
          return;
        }
      } else {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        // Fetch the profile immediately after login rather than relying only on the
        // asynchronous auth-state callback to reveal administrator controls.
        await refreshSession(data.session);
        els.authModal.close();
        await loadBooks();
        if (await resumePurchase()) return;
        if (isAdmin() && !els.bookModal.open) {
          toast("Administrator access confirmed. Opening your dashboard.");
          await openAdmin();
        } else {
          toast("You're signed in.");
        }
      }
    } catch (error) {
      showMessage(els.authMessage, error.message || "Authentication failed.", "error");
    } finally {
      setBusy(els.authSubmit, false);
    }
  }

  async function loadTenantMemberships() {
    const epoch = sessionVersion;
    tenantMemberships = [];
    activeTenant = null;
    activeTenantId = null;
    if (!currentUser || !supabase) return;
    try {
      const { data: memberships, error } = await supabase.from("tenant_members").select("tenant_id,role").eq(
        "user_id",
        currentUser.id,
      );
      if (epoch !== sessionVersion) return;
      if (error) throw error;
      const roles = new Map((memberships || []).map((row) => [row.tenant_id, row.role]));
      let tenantQuery = supabase.from("tenants").select("id,name,slug,description,logo_url,primary_color")
        .order("created_at", { ascending: true });
      if (!profile?.is_admin) {
        const ids = [...roles.keys()];
        if (!ids.length) {
          tenantMemberships = [];
          return;
        }
        tenantQuery = tenantQuery.in("id", ids);
      }
      const { data: tenants, error: tenantError } = await tenantQuery;
      if (epoch !== sessionVersion) return;
      if (tenantError) throw tenantError;
      tenantMemberships = (tenants || []).map((tenant) => ({
        ...tenant,
        role: roles.get(tenant.id) || (profile?.is_admin ? "platform_admin" : null),
      }));
      const saved = (() => {
        try {
          return localStorage.getItem("bookvault-active-tenant");
        } catch {
          return null;
        }
      })();
      activeTenant = tenantMemberships.find((tenant) => tenant.id === saved) || tenantMemberships[0] || null;
      activeTenantId = activeTenant?.id || null;
      if (activeTenantId) {
        try {
          localStorage.setItem("bookvault-active-tenant", activeTenantId);
        } catch {}
      }
    } catch (error) {
      console.error("BookVault tenants:", error);
      toast(
        `Could not load bookstore permissions: ${error.message || "Check the V3 SQL migration."}`,
        "error",
      );
    }
    updateTenantWorkspace();
  }

  function updateTenantWorkspace() {
    if (!els.tenantSelect) return;
    els.tenantSelect.innerHTML = tenantMemberships.map((tenant) =>
      `<option value="${escapeHtml(tenant.id)}">${escapeHtml(tenant.name)}${
        tenant.role === "platform_admin" ? " · Platform" : ""
      }</option>`
    ).join("");
    if (activeTenantId) els.tenantSelect.value = activeTenantId;
    displayView();
    els.tenantProfileForm.hidden = !isAdmin();
    if (activeTenant) {
      $("tenantEditName").value = activeTenant.name || "";
      $("tenantEditSlug").value = activeTenant.slug || "";
      $("tenantEditDescription").value = activeTenant.description || "";
    }
    if (els.adminStats) els.adminStats.hidden = !isAdmin();
    if (els.adminColumns) els.adminColumns.hidden = !isAdmin();
    if (els.tenantStatus) {
      els.tenantStatus.textContent = activeTenant
        ? `Active bookstore: ${activeTenant.name} · ${activeTenant.slug}`
        : "You do not have a bookstore yet. Create one to start publishing and managing your own collection.";
      els.tenantStatus.className = "form-message";
    }
    if (els.adminIdentity && currentUser) {
      els.adminIdentity.textContent = `${currentUser.email}${
        isAdmin() ? ` · ${activeTenant?.name || "Bookstore admin"}` : " · Reader account"
      }`;
    }
  }

  async function refreshSession(session) {
    const epoch = ++sessionVersion;
    if (currentUser?.id !== session?.user?.id) {
      clearFinance();
      view = "store";
      rights = {};
      catalogueVersion++;
      if (currentUser) {
        for (const dialog of [els.bookModal, els.adminModal, $("readerModal")]) {
          if (dialog.open) dialog.close();
        }
        closeReader();
        requestedBook = null;
        selectedBook = null;
      }
      resetEdit();
      els.tenantForm.reset();
      els.tenantProfileForm.reset();
      books = [];
      els.adminBookList.replaceChildren();
      els.adminStats.replaceChildren();
      $("personalGrid").replaceChildren();
    }
    currentUser = session?.user || null;
    profile = null;
    if (currentUser && supabase) {
      try {
        const { data, error } = await supabase.from("profiles").select("id,display_name,is_admin").eq(
          "id",
          currentUser.id,
        ).maybeSingle();
        if (error) throw error;
        if (epoch !== sessionVersion) return;
        profile = data;
      } catch (error) {
        console.error("BookVault profile:", error);
        // Keep the failure visible instead of silently treating a profile-policy
        // error as an ordinary reader account.
        if (currentUser) {
          toast(
            `Could not load your account permissions: ${
              error.message || "profile query failed"
            }. Check the Supabase SQL policies.`,
            "error",
          );
        }
      }
    }
    if (epoch !== sessionVersion) return;
    const access = currentUser ? await rpc("bv_access").catch(() => ({})) : {};
    if (epoch !== sessionVersion) return;
    rights = access;
    await loadTenantMemberships();
    if (epoch !== sessionVersion) return;
    const label = currentUser ? "Account" : "Sign in";
    els.authButton.textContent = currentUser ? "My account" : label;
    els.mobileAuthBtn.textContent = currentUser ? "My account / Bookstore" : label;
    els.headerAdminBtn.hidden = !currentUser;
    if (rights.reviewer) {
      els.authButton.textContent = rights.pending ? "Withdrawals (" + rights.pending + ")" : "Withdrawals";
    }
    els.heroAccountBtn.textContent = currentUser
      ? (isAdmin() ? "Open bookstore dashboard" : "Create a bookstore")
      : "Create a free account →";
    els.bannerAccountBtn.textContent = currentUser
      ? (isAdmin() ? "Open dashboard" : "Create bookstore")
      : "Join BookVault →";
    if (rights.reviewer) {
      els.heroAccountBtn.textContent = "Review withdrawals";
      els.bannerAccountBtn.textContent = "Review withdrawals";
    }
    updateTenantWorkspace();
    await loadPersonalData();
  }

  async function handleAuthButton() {
    if (!currentUser) return openAuth("signin");
    return openAdmin();
  }

  async function openAdmin() {
    if (!ensureConfigured()) return;
    if (!currentUser) return openAuth("signin");
    await refreshSession({ user: currentUser });
    if (!currentUser) return;
    if (!els.adminModal.open) els.adminModal.showModal();
    changeView(rights.reviewer ? "queue" : "store");
    updateTenantWorkspace();
    if (isAdmin()) await loadAdminData();
    else if (els.adminBookList) {
      els.adminBookList.innerHTML =
        `<p class="muted">Create a bookstore profile above to start managing your own catalogue.</p>`;
    }
  }

  async function createTenant(event) {
    event.preventDefault();
    if (!ensureConfigured() || !currentUser) return openAuth("signin");
    const name = $("tenantName").value.trim();
    const slug = $("tenantSlug").value.trim().toLowerCase();
    const description = $("tenantDescription").value.trim() || null;
    setBusy($("createTenantBtn"), true, "Creating…");
    showMessage(els.tenantMessage, "Creating your bookstore profile…");
    try {
      const { data, error } = await supabase.rpc("create_bookvault_tenant", {
        p_name: name,
        p_slug: slug,
        p_description: description,
      });
      if (error) throw error;
      const created = Array.isArray(data) ? data[0] : data;
      if (!created?.id) {
        throw new Error(
          "The bookstore was created but its details could not be loaded. Refresh and check your tenant list.",
        );
      }
      $("tenantForm").reset();
      $("tenantSlug").dataset.edited = "";
      showMessage(els.tenantMessage, "Bookstore created successfully.", "success");
      await refreshSession({ user: currentUser });
      resetEdit();
      activeTenantId = created.id;
      activeTenant = tenantMemberships.find((item) => item.id === created.id) || null;
      try {
        localStorage.setItem("bookvault-active-tenant", created.id);
      } catch {}
      updateTenantWorkspace();
      toast(`Created ${created.name}.`);
      if (isAdmin()) await loadAdminData();
    } catch (error) {
      showMessage(els.tenantMessage, error.message || "Could not create bookstore.", "error");
    } finally {
      setBusy($("createTenantBtn"), false);
    }
  }

  async function updateTenantProfile(event) {
    event.preventDefault();
    if (!activeTenantId || !isAdmin()) {
      return showMessage(
        els.tenantProfileMessage,
        "Choose a bookstore where you have administrator access.",
        "error",
      );
    }
    const payload = {
      name: $("tenantEditName").value.trim(),
      slug: $("tenantEditSlug").value.trim().toLowerCase(),
      description: $("tenantEditDescription").value.trim() || null,
      updated_at: new Date().toISOString(),
    };
    setBusy($("saveTenantProfileBtn"), true, "Saving…");
    try {
      const { error } = await supabase.from("tenants").update(payload).eq("id", activeTenantId);
      if (error) throw error;
      showMessage(els.tenantProfileMessage, "Bookstore profile updated.", "success");
      const selectedId = activeTenantId;
      await loadTenantMemberships();
      activeTenantId = selectedId;
      activeTenant = tenantMemberships.find((item) => item.id === selectedId) || null;
      updateTenantWorkspace();
      toast("Bookstore profile saved.");
    } catch (error) {
      showMessage(els.tenantProfileMessage, error.message || "Could not update bookstore profile.", "error");
    } finally {
      setBusy($("saveTenantProfileBtn"), false);
    }
  }

  async function loadAdminData() {
    if (!isAdmin()) return;
    const tenant = activeTenantId, epoch = sessionVersion;
    els.adminBookList.innerHTML = `<p class="muted">Loading book management data…</p>`;
    try {
      if (!activeTenantId) throw new Error("Choose or create a bookstore first.");
      const { data: stats, error: statsError } = await supabase.rpc("admin_book_stats", {
        p_tenant_id: activeTenantId,
      });
      if (tenant !== activeTenantId || epoch !== sessionVersion) return;
      if (statsError) throw statsError;
      const stat = Array.isArray(stats) ? stats[0] : stats;
      els.adminStats.innerHTML = `
        <div class="stat-card"><span>Published books</span><strong>${
        fmtNumber(stat?.published_books)
      }</strong></div>
        <div class="stat-card"><span>Total download requests</span><strong>${
        fmtNumber(stat?.total_downloads)
      }</strong></div>
        <div class="stat-card"><span>Unique readers</span><strong>${
        fmtNumber(stat?.unique_readers)
      }</strong></div>`;
      const { data, error } = await supabase.from("admin_books").select("*").eq("tenant_id", activeTenantId)
        .order("created_at", { ascending: false });
      if (error) throw error;
      if (tenant !== activeTenantId || epoch !== sessionVersion) return;
      renderAdminBooks((data || []).map((book) => ({
        ...book,
        cover_url: book.cover_path
          ? supabase.storage.from(COVER_BUCKET).getPublicUrl(book.cover_path).data.publicUrl
          : null,
      })));
    } catch (error) {
      console.error("BookVault admin:", error);
      els.adminBookList.innerHTML = `<p class="form-message error">Unable to load admin data: ${
        escapeHtml(error.message || "Check the SQL setup and admin permissions.")
      }</p>`;
    }
  }

  function renderAdminBooks(list) {
    if (!list.length) {
      els.adminBookList.innerHTML =
        `<p class="muted">No books yet. Upload your first book using the form.</p>`;
      return;
    }
    els.adminBookList.innerHTML = list.map((book) => `
      <div class="admin-book-row">
        <div class="admin-thumb">${
      book.cover_url ? `<img src="${escapeHtml(book.cover_url)}" alt="" loading="lazy">` : ""
    }</div>
        <div class="admin-row-info"><strong>${escapeHtml(book.title)}</strong><small>${
      escapeHtml(book.author || "Unknown author")
    } · ${fmtNumber(book.download_count)} downloads · ${
      fmtNumber(book.unique_downloaders)
    } unique</small><small>${book.is_published ? "Published" : "Draft"} · ${
      escapeHtml((book.formats || []).join(", "))
    } · ${book.is_paid ? `Paid · ₦${fmtNumber(book.price_ngn)}` : "Free"}</small>
        <div class="admin-row-actions"><button data-edit="${
      escapeHtml(book.id)
    }">Edit details</button><button data-toggle="${escapeHtml(book.id)}" data-published="${
      book.is_published ? "true" : "false"
    }">${book.is_published ? "Unpublish" : "Publish"}</button><button class="danger" data-delete="${
      escapeHtml(book.id)
    }">Delete</button></div></div>
      </div>`).join("");
    els.adminBookList.querySelectorAll("[data-edit]").forEach((button) =>
      button.addEventListener("click", () => editBook(list.find((book) => book.id === button.dataset.edit)))
    );
    els.adminBookList.querySelectorAll("[data-toggle]").forEach((button) =>
      button.addEventListener(
        "click",
        () => togglePublish(button.dataset.toggle, button.dataset.published === "true"),
      )
    );
    els.adminBookList.querySelectorAll("[data-delete]").forEach((button) =>
      button.addEventListener("click", () => deleteBook(button.dataset.delete))
    );
  }

  function editBook(book) {
    if (!book) return;
    editingBookId = book.id;
    $("bookTitle").value = book.title || "";
    $("bookAuthor").value = book.author || "";
    $("bookIsbn").value = book.isbn || "";
    $("bookCategory").value = book.category || "";
    $("bookDescription").value = book.description || "";
    $("bookPublished").checked = Boolean(book.is_published);
    $("bookIsPaid").checked = Boolean(book.is_paid);
    $("bookPrice").value = Number(book.price_ngn || 1000);
    $("bookPriceWrap").hidden = !book.is_paid;
    $("bookFile").required = false;
    $("uploadHeading").textContent = "Edit book details";
    $("saveBookBtn").textContent = "Save changes";
    $("cancelEditBtn").hidden = false;
    showMessage(els.uploadMessage, "Choose a new book file only if you want to replace the existing file.");
    $("uploadForm").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function resetEdit() {
    editingBookId = null;
    els.uploadForm.reset();
    $("bookFile").required = true;
    $("bookIsPaid").checked = false;
    $("bookPrice").value = "1000";
    $("bookPriceWrap").hidden = true;
    $("uploadHeading").textContent = "Add a book";
    $("saveBookBtn").textContent = "Upload book";
    $("cancelEditBtn").hidden = true;
    showMessage(els.uploadMessage, "");
  }

  function validBookFile(file) {
    if (!file) return { ok: false, message: "Choose a PDF or EPUB file." };
    const name = file.name.toLowerCase();
    const isPdf = file.type === "application/pdf" || name.endsWith(".pdf");
    const isEpub = file.type === "application/epub+zip" || name.endsWith(".epub");
    if (!isPdf && !isEpub) return { ok: false, message: "Only PDF and EPUB files are supported." };
    if (file.size > MAX_BOOK_BYTES) {
      return {
        ok: false,
        message:
          "This file exceeds the 40 MB app limit. Compress it or raise the limit after checking your storage plan.",
      };
    }
    if (file.size === 0) return { ok: false, message: "The selected file is empty." };
    return { ok: true, format: isPdf ? "PDF" : "EPUB" };
  }

  async function uploadFile(bucket, file, path, contentType, upsert = false) {
    const { data, error } = await supabase.storage.from(bucket).upload(path, file, {
      cacheControl: "3600",
      upsert,
      contentType: contentType || file.type || "application/octet-stream",
    });
    if (error) throw error;
    return data.path;
  }

  async function handleUpload(event) {
    event.preventDefault();
    if (!ensureConfigured() || !isAdmin() || !activeTenantId) {
      return toast("Choose a bookstore where you have administrator access.", "error");
    }
    const tenant = activeTenantId, editing = editingBookId, epoch = sessionVersion;
    const title = $("bookTitle").value.trim();
    const isPaid = $("bookIsPaid").checked;
    const priceNgn = isPaid ? Number($("bookPrice").value) : 0;
    if (isPaid && (!Number.isFinite(priceNgn) || priceNgn <= 0 || priceNgn > 999999999)) {
      return showMessage(els.uploadMessage, "Enter a valid price greater than ₦0.", "error");
    }
    const file = $("bookFile").files[0];
    const cover = $("bookCover").files[0];
    if (!title) return showMessage(els.uploadMessage, "Book title is required.", "error");
    if (!editingBookId || file) {
      const validation = validBookFile(file);
      if (!validation.ok) return showMessage(els.uploadMessage, validation.message, "error");
    }
    if (cover && (!/^image\/(jpeg|png|webp)$/.test(cover.type) || cover.size > MAX_COVER_BYTES)) {
      return showMessage(
        els.uploadMessage,
        "Cover must be JPG, PNG, or WebP and no larger than 3 MB.",
        "error",
      );
    }
    const submit = $("saveBookBtn");
    setBusy(submit, true, "Saving…");
    showMessage(els.uploadMessage, "Uploading securely. Keep this window open…");
    let uploadedBookPath = null;
    let uploadedCoverPath = null;
    try {
      const id = editingBookId || crypto.randomUUID();
      if (file) {
        const validation = validBookFile(file);
        const path = `${tenant}/${id}/${Date.now()}-${safeFileName(file.name)}`;
        uploadedBookPath = await uploadFile(
          BOOK_BUCKET,
          file,
          path,
          validation.format === "PDF" ? "application/pdf" : "application/epub+zip",
        );
      }
      if (cover) {
        const ext = cover.name.split(".").pop().toLowerCase();
        const path = `${tenant}/${id}/${Date.now()}-${safeFileName(`cover.${ext}`)}`;
        uploadedCoverPath = await uploadFile(COVER_BUCKET, cover, path, cover.type);
      }

      if (tenant !== activeTenantId || editing !== editingBookId || epoch !== sessionVersion) {
        throw new Error("Bookstore changed. Review the selected store and retry.");
      }
      const payload = {
        title,
        author: $("bookAuthor").value.trim() || null,
        isbn: $("bookIsbn").value.trim() || null,
        category: $("bookCategory").value.trim() || null,
        description: $("bookDescription").value.trim() || null,
        is_published: $("bookPublished").checked,
        is_paid: isPaid,
        price_ngn: priceNgn,
        tenant_id: activeTenantId,
      };
      if (uploadedBookPath) {
        payload.storage_path = uploadedBookPath;
        payload.file_format = file.name.toLowerCase().endsWith(".epub") ? "EPUB" : "PDF";
        payload.file_size = file.size;
      } else if (!editingBookId) {
        throw new Error("Choose a book file.");
      }
      if (uploadedCoverPath) payload.cover_path = uploadedCoverPath;
      if (editingBookId) {
        const { error } = await supabase.from("books").update(payload).eq("id", id).eq(
          "tenant_id",
          activeTenantId,
        );
        if (error) throw error;
      } else {
        payload.id = id;
        payload.tenant_id = activeTenantId;
        const { error } = await supabase.from("books").insert(payload);
        if (error) throw error;
      }
      if (tenant !== activeTenantId || epoch !== sessionVersion) return;
      const wasEditing = Boolean(editingBookId);
      resetEdit();
      toast(wasEditing ? "Book updated." : "Book uploaded.");
      await Promise.all([loadBooks(), loadAdminData()]);
    } catch (error) {
      console.error("BookVault upload:", error);
      showMessage(els.uploadMessage, error.message || "Could not save the book.", "error");
      // Files uploaded before a database error may remain as harmless orphaned private objects.
    } finally {
      setBusy(submit, false);
    }
  }

  async function getAdminBook(id) {
    const { data, error } = await supabase.from("admin_books").select("*").eq("id", id).eq(
      "tenant_id",
      activeTenantId,
    ).single();
    if (error) throw error;
    return data;
  }

  async function togglePublish(id, wasPublished) {
    if (!confirm(`${wasPublished ? "Unpublish" : "Publish"} this book?`)) return;
    try {
      const { error } = await supabase.from("books").update({ is_published: !wasPublished }).eq("id", id).eq(
        "tenant_id",
        activeTenantId,
      );
      if (error) throw error;
      toast(wasPublished ? "Book unpublished." : "Book published.");
      await Promise.all([loadBooks(), loadAdminData()]);
    } catch (error) {
      toast(error.message || "Could not update book.", "error");
    }
  }

  async function deleteBook(id) {
    const book = await getAdminBook(id).catch((error) => {
      toast(error.message, "error");
      return null;
    });
    if (!book || !confirm(`Delete “${book.title}” and its download history? This cannot be undone.`)) return;
    try {
      // Let the database reject deletion of sold books before touching any file.
      const { error } = await supabase.rpc("admin_delete_book", { p_book_id: id });
      if (error) throw error;
      const removals = [[BOOK_BUCKET, book.storage_path], [COVER_BUCKET, book.cover_path]].filter((
        [, path],
      ) => path);
      const results = await Promise.allSettled(
        removals.map(([bucket, path]) => supabase.storage.from(bucket).remove([path])),
      );
      const remains = results.some((r) => r.status === "rejected" || r.value.error || !r.value.data?.length);
      toast(remains ? "Book removed. Review unlinked files in Storage." : "Book deleted.");
      resetEdit();
      await Promise.all([loadBooks(), loadAdminData()]);
    } catch (error) {
      toast(error.message || "Could not delete book.", "error");
    }
  }

  function wireEvents() {
    document.querySelectorAll("[data-view]").forEach((b) => b.onclick = () => changeView(b.dataset.view));
    $("financeReload").onclick = () => loadFinance();
    window.addEventListener("pagehide", () => {
      clearFinance();
    });
    window.addEventListener("pageshow", async (e) => {
      if (!e.persisted || !supabase) return;
      const { data: { session } } = await supabase.auth.getSession();
      await refreshSession(session);
      await loadBooks();
      if (els.bookModal.open && selectedBook) await openBook(selectedBook.id);
      if (els.adminModal.open && view !== "store") await loadFinance();
    });
    els.adminModal.addEventListener("close", () => {
      clearFinance();
      view = "store";
      displayView();
    });
    els.search.addEventListener("input", () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(renderBooks, 100);
    });
    els.category.addEventListener("change", renderBooks);
    els.sort.addEventListener("change", renderBooks);
    $("clearFiltersBtn").addEventListener("click", () => {
      els.search.value = "";
      els.category.value = "";
      els.sort.value = "newest";
      renderBooks();
    });
    $("myShelfButton").addEventListener("click", () => {
      $("personalSection").scrollIntoView({ behavior: "smooth" });
      renderPersonalShelf();
    });
    document.querySelectorAll("[data-shelf-tab]").forEach((button) =>
      button.addEventListener("click", () => {
        shelfTab = button.dataset.shelfTab;
        renderPersonalShelf();
      })
    );
    $("favoriteBookBtn").addEventListener("click", toggleFavorite);
    $("shareBookBtn").addEventListener("click", shareBook);
    $("readBookBtn").addEventListener("click", () => {
      if (selectedBook) openReader(selectedBook);
    });
    $("reviewForm").addEventListener("submit", submitReview);
    $("closeReaderBtn").addEventListener("click", () => {
      $("readerModal").close();
      closeReader();
    });
    $("readerModal").addEventListener("close", closeReader);
    $("readerPrevBtn").addEventListener("click", async () => {
      if (epubRendition) await epubRendition.prev();
      else if (pdfDocument && pdfPage > 1) {
        pdfPage--;
        await renderPdfPage();
      }
    });
    $("readerNextBtn").addEventListener("click", async () => {
      if (epubRendition) await epubRendition.next();
      else if (pdfDocument && pdfPage < pdfDocument.numPages) {
        pdfPage++;
        await renderPdfPage();
      }
    });
    window.addEventListener("resize", () => {
      if (pdfDocument) renderPdfPage();
    });
    $("mobileSearchBtn").addEventListener("click", () => {
      $("library").scrollIntoView({ behavior: "smooth" });
      setTimeout(() => els.search.focus(), 350);
    });
    els.authButton.addEventListener("click", handleAuthButton);
    els.mobileAuthBtn.addEventListener("click", async () => {
      $("mobileMenu").hidden = true;
      if (currentUser) return openAdmin();
      openAuth("signin");
    });
    [els.heroAccountBtn, els.bannerAccountBtn].forEach((button) =>
      button.addEventListener("click", () => {
        if (currentUser) openAdmin();
        else openAuth("signup");
      })
    );
    els.headerAdminBtn.addEventListener("click", openAdmin);
    document.querySelectorAll("[data-auth-mode]").forEach((button) =>
      button.addEventListener("click", () => {
        authMode = button.dataset.authMode;
        updateAuthMode();
        showMessage(els.authMessage, "");
      })
    );
    els.authForm.addEventListener("submit", handleAuth);
    els.uploadForm.addEventListener("submit", handleUpload);
    $("bookIsPaid").addEventListener("change", () => {
      $("bookPriceWrap").hidden = !$("bookIsPaid").checked;
    });
    els.tenantForm.addEventListener("submit", createTenant);
    els.tenantProfileForm.addEventListener("submit", updateTenantProfile);
    els.tenantSelect.addEventListener("change", async () => {
      clearFinance();
      offset = 0;
      resetEdit();
      els.adminStats.replaceChildren();
      els.adminBookList.replaceChildren();
      activeTenantId = els.tenantSelect.value || null;
      activeTenant = tenantMemberships.find((item) => item.id === activeTenantId) || null;
      try {
        if (activeTenantId) localStorage.setItem("bookvault-active-tenant", activeTenantId);
      } catch {}
      updateTenantWorkspace();
      if (view === "wallet") loadFinance();
      if (isAdmin()) await loadAdminData();
    });
    $("tenantName").addEventListener("input", () => {
      if (!$("tenantSlug").dataset.edited) {
        $("tenantSlug").value = $("tenantName").value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "").slice(0, 80);
      }
    });
    $("tenantSlug").addEventListener("input", () => {
      $("tenantSlug").dataset.edited = "true";
    });
    $("cancelEditBtn").addEventListener("click", resetEdit);
    $("refreshAdminBtn").addEventListener("click", loadAdminData);
    $("signOutBtn").addEventListener("click", async () => {
      const { error } = await supabase.auth.signOut();
      if (error) toast(error.message, "error");
      else {
        els.adminModal.close();
        toast("Signed out.");
      }
    });
    $("menuBtn").addEventListener("click", () => {
      const menu = $("mobileMenu");
      menu.hidden = !menu.hidden;
      $("menuBtn").setAttribute("aria-expanded", String(!menu.hidden));
    });
    $("mobileMenu").querySelectorAll("a").forEach((link) =>
      link.addEventListener("click", () => {
        $("mobileMenu").hidden = true;
        $("menuBtn").setAttribute("aria-expanded", "false");
      })
    );
    document.querySelectorAll("[data-close]").forEach((button) =>
      button.addEventListener("click", () => $(button.dataset.close).close())
    );
    [els.authModal, els.bookModal, els.adminModal].forEach((dialog) =>
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) dialog.close();
      })
    );
    document.addEventListener("keydown", (event) => {
      if (
        event.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName) &&
        !event.ctrlKey && !event.metaKey
      ) {
        event.preventDefault();
        $("library").scrollIntoView({ behavior: "smooth" });
        setTimeout(() => els.search.focus(), 350);
      }
      if (event.key === "Escape") {
        $("mobileMenu").hidden = true;
        $("menuBtn").setAttribute("aria-expanded", "false");
      }
    });
    $("year").textContent = new Date().getFullYear();
  }

  async function init() {
    wireEvents();
    if (!configured || !window.supabase?.createClient) {
      els.setupNotice.hidden = false;
      els.bookCount.textContent = "Setup required";
      els.bookGrid.innerHTML =
        `<div class="loading-state"><p>Connect Supabase to load the live book collection.</p></div>`;
      return;
    }
    supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
    const { data: { session } } = await supabase.auth.getSession();
    await refreshSession(session);
    await loadBooks();
    if (returnRef) {
      sharedLinkHandled = true;
      await resumePurchase();
    }
    supabase.auth.onAuthStateChange((_event, sessionNow) => {
      // Avoid making a Supabase request inside the auth callback's synchronous stack.
      setTimeout(async () => {
        if (currentUser?.id === sessionNow?.user?.id) return;
        await refreshSession(sessionNow);
        await loadBooks();
        if (currentUser) await resumePurchase();
      }, 0);
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
