# BookVault 3.1 • Paystack and publisher withdrawals

BookVault takes every card or bank payment through one Paystack integration. Each bookstore has a private earnings report. The only action a publisher can take with earnings is to request a withdrawal. The reviewer you designate receives every bookstore's requests in BookVault. There is no automatic payout, deposit, internal transfer, stored-value account or customer spending balance.

**Deployment status** | This is a tested source package. You still need to configure your Supabase project, pick your reviewer and connect your own Paystack account. Keep all real credentials out of this ZIP and out of chat.

## How much the publisher earns

All amounts are NGN. The server calculates in integer kobo. It subtracts the fee returned by Paystack's verification API, rounds 5% of the remainder to the nearest kobo (half up) for BookVault and assigns the rest to the publisher. A missing or invalid fee stops verification. No estimated fee is used.

| Illustrative transaction | Amount |
| --- | ---: |
| Book price | ₦1,000.00 |
| Example verified Paystack fee | −₦20.00 |
| Amount after fee | ₦980.00 |
| BookVault commission | −₦49.00 |
| Publisher earnings | **₦931.00** |

The wallet subtracts holds, pending and processing requests, and completed withdrawals from verified publisher earnings. Rejections release the reservation. Reversals can leave a shortfall which offsets subsequent earnings. A successful charge can precede bank settlement. Confirm available settlement funds before paying a request. The example fee above is fictional. Actual fees are supplied by Paystack.

## 1. Start in a separate test project

Use the Supabase Dashboard in a mobile browser or on a computer. Acode can edit the extracted frontend on Android. There is no frontend build step. For a first trial, use a separate Supabase project, Paystack test credentials, fictional bank details and test books. A project is locked to its chosen mode to keep test sales, downloads and withdrawals out of the live database. Use a different project for live data.

Back up the database, Storage objects, deployed pages, permissions and previous function configuration before updating your existing project. The supplied schema files are the baseline. Check custom policies and functions in your own project. Do not run the initial setup again on V3.

| Starting point | Run these files once in SQL Editor from left to right |
| --- | --- |
| Working V3 Foundations | `bookvault-v3.1-payments.sql` only |
| Working V2 | `bookvault-v3-migration.sql` → `bookvault-v3.1-payments.sql` |
| Empty test project | `supabase-setup.sql` → `bookvault-v2-migration.sql` → `bookvault-v3-migration.sql` → `bookvault-v3.1-payments.sql` |

The V3.1 migration uses one transaction. It adds a private schema and updates permissions, views, file guards and purchase checks. It preserves existing books, files, events, memberships and purchases. It does not infer earnings from historical purchase rows. It stops on an existing finance schema, an unsafe bucket, disabled key RLS protections, duplicate private paths or conflicting V3 paths. Resolve the reported problem before retrying a failed migration. Never expose `bv_finance` through the Data API. Do not make `book-files` public. Public covers stay in `book-covers`.

Audit storefront ownership before enabling checkout. V3 made existing platform admins co-owners of the original library when it migrated older books. Each owner of a given store can request payment against the same earnings. Use separate storefronts for publishers with separate finances. Ordinary store admins and platform admins have no wallet access unless explicitly listed as an owner.

```sql
select t.name, t.slug, m.user_id, m.role
from public.tenants t join public.tenant_members m on m.tenant_id=t.id
order by t.slug, m.role;

select b.id, b.title from public.books b
where not exists (
  select 1 from storage.objects o where o.bucket_id='book-files' and o.name=b.storage_path
);
```

The second query should be empty for active books. Recover missing objects from backups before listing a paid title. Check existing custom Storage rules, signed URLs, privileged RPCs and any legacy file-serving endpoints. Previously issued links and downloaded copies cannot be recalled by changing a database policy.

## 2. Choose the reviewer account

Sign up and confirm the email of a dedicated BookVault user. In Supabase **Authentication → Users**, copy the UUID of the account you choose. Run the following in the project's SQL Editor as the trusted database owner. Replace the placeholder. Use `test` for the test project and `live` only when configuring your separate production project.

```sql
select bv_finance.configure('YOUR_CONFIRMED_AUTH_USER_UUID'::uuid, 'test');
```

This creates the one reviewer assignment or replaces it. Repeating the command with a new UUID and the same mode moves the queue, including open requests, to the new reviewer. Refresh the dashboard after a change. Keep this role separate from the publishing account. Self-review and withdrawal requests from the reviewer are blocked. A normal BookVault admin flag alone cannot claim the queue. Protect this account and restrict access to Supabase project administrators.

No reviewer has been preselected. Until configuration, paid checkout and new requests are disabled. Existing free downloads remain available.

## 3. Connect one Paystack integration

1. Pick a stable HTTPS storefront URL. Use its exact path, including a trailing slash if applicable, with no query string or fragment. Set up the matching Supabase Auth site and redirect URLs.
2. In Supabase **Edge Functions → Secrets**, add `BOOKVAULT_SITE_URL` with that storefront URL and `PAYSTACK_SECRET_KEY` with the matching secret from your one Paystack account. Use a test key in staging and a live key in production. The function uses Supabase's built-in project keys. It never needs a publisher key or split code.
3. If Paystack has a webhook signing secret for this mode, add `PAYSTACK_WEBHOOK_SECRET` with the complete signing secret including its prefix. When set, BookVault requires the timestamped Paystack-Signature header. If your account still sends only x-paystack-signature, leave this variable **unset** until the new header is active. The legacy signature is checked against the API secret. An invalid signature fails closed.
4. In **Edge Functions**, create a function named `bookvault-payments` via the editor. Paste the complete contents of `supabase/functions/bookvault-payments/index.ts` and deploy. Set **Verify JWT** off for this function only, since Paystack has no Supabase session. The handler verifies raw webhook signatures and validates browser tokens through Supabase Auth. Keep other functions' checks intact. The included `supabase/config.toml` sets this option for CLI deployments.
5. Copy the deployed function URL to the matching test or live **Webhook URL** field of the main Paystack integration. The typical form is `https://PROJECT_REF.supabase.co/functions/v1/bookvault-payments`. If another app already uses that webhook, preserve its routing through a trusted server dispatcher or use a dedicated integration before changing anything. Keep the exact request bytes and signature headers.
6. Keep secrets only in Supabase. The browser receives the hosted Paystack checkout URL. The server creates a random reference, locks the current price, records the authenticated buyer and bookstore, and rechecks the provider transaction before creating a purchase. The same verification handles the browser return and signed webhook. It checks the reference, mode, transaction status, amount, NGN currency, fee and customer email.

For CLI users with a linked project, run `supabase functions deploy bookvault-payments` from this folder after setting secrets. Merge the function section into an existing CLI configuration when appropriate. You do not need a separate Node server, payment-splitting service, SMS or email notification service. Check your Supabase and hosting quotas. Paystack processing fees still apply.

## 4. Deploy only the three frontend files

Open `script.js` and replace `YOUR_SUPABASE_PROJECT_URL` and `YOUR_SUPABASE_ANON_KEY` with your project's URL and browser-safe publishable or anon key. Retain your existing project values on an upgrade. Never paste a service-role key, secret key or webhook secret here.

Publish only `index.html`, `style.css` and `script.js` to the exact URL configured above. Use your existing static host or a static hosting free plan. For a phone-only deployment, copy these three files into an empty folder and use your host's folder upload or Git-based deployment. The SQL, tests, project settings and Edge Function source stay out of the public folder. Reload after updating and clear any older cached build. The web app uses the network for Supabase and its reader libraries.

## 5. Walk through a test purchase

- Create separate publisher, reader and reviewer accounts. Sign in as the publisher and use **My account → Bookstore** to create the storefront, then upload a free PDF and a paid EPUB. Try each format in the opposite pricing mode too. Existing admins retain their catalogue permissions.
- Sign in as the ordinary reader. Check free downloads, favourites, progress, reviews and the per-book unique account count. Paid titles must stay locked before verification. Owners and catalogue administrators may already have file access, so use a separate reader.
- Pay through **Test checkout** with [Paystack test details](https://paystack.com/docs/payments/test-payments/). Check **Purchases** on the bookshelf, browser reading and a fresh signed download. If the return is interrupted, open the book and use **Check payment**. Never repeat a charge based on a failed redirect alone.
- In the publisher's **Publisher wallet**, confirm the exact gross, fee, commission and share against Paystack. Rechecking one reference must produce only one credit. Log in as a different storefront owner and confirm the original earnings are private.
- Request a partial withdrawal with fictional bank information. Check that the reserved amount cannot be requested again. Sign in with the chosen reviewer account. Open **Withdrawals**, then **Start review**. Only the reviewer can reveal active bank details. Reject once with a reason. Confirm the publisher's available amount recovers.
- In the test project only, complete another request using a fictional test reference. Check history and the remaining earnings. In production, always confirm the transfer succeeded before recording it. Verify the real webhook delivery reports HTTP 200. Test with the browser closed so the callback cannot mask a webhook configuration problem.

## 6. Review and reconcile live requests

The dashboard is the inbox. Its count refreshes when opened or refreshed. There are no outside notifications. Check the immutable request ID, store ID, settled sale proceeds, account name and number against independent evidence. Treat publisher-entered bank details as unverified. Only submit bank details you have permission to use.

1. **Pending** reserves the amount. Start review once. An already processing request may have been handled in another session.
2. **Processing** keeps the reservation. Verify the destination independently and use the request ID as a reconciliation key. Make a single manual bank transfer outside BookVault. If the bank result is uncertain, leave it processing until the bank confirms it. No button in this build initiates a bank transfer.
3. **Record paid transfer** requires a unique bank reference. **Reject** requires a reason and releases the reservation. Never reject a transfer that was sent. Both actions close the request and clear its full bank number and account name from the active table. The bank, last four digits, timestamps, decision and reviewer identifiers remain. Restrict backups and logs as sensitive data.

Signed refund or dispute events that match an order put its full earnings on hold. They require reconciliation. Linked duplicate payments are flagged for manual investigation, with one purchase credited. Unmatched events require checking Paystack and function logs. Review the provider dashboard before every payout. A payout request is not proof that a charge has settled. Holds can arrive after a request and can block payment recording. If a transfer already succeeded, reconcile it before taking further action. Never send it again.

For the trusted database owner, the following query lists payments to reconcile. It excludes customer email and bank numbers.

```sql
select ref,tenant,title,gross,fee,commission,net,issue,verified_at,reversed_at
from bv_finance.orders
where issue is not null or verified_at is null
order by created_at desc;
```

Use the private reconciliation function only after checking provider evidence. `reverse` is for a confirmed full refund or final chargeback. It removes earnings and revokes the purchase. `release` clears a hold on an existing valid sale. A partial refund stays held until separately reconciled. Automated partial-refund accounting is outside this release.

```sql
-- Choose only the applicable action, after verification.
-- select bv_finance.resolve('bv-REFERENCE','reverse','Confirmed full refund and provider reference');
-- select bv_finance.resolve('bv-REFERENCE','release','Dispute won and settlement confirmed');
```

To pause new checkout sessions and withdrawal requests without erasing financial records, run `update bv_finance.config set enabled=false where singleton;`. Previously initialized payments may still complete. Keep verification and webhook processing online. Restore with `enabled=true` after reconciliation. This switch does not stop manual review of existing requests. If deployment fails, keep the database protections in place, pause new payments and redeploy the previous static build while investigating. Avoid rolling back a database over later financial events.

## Verification and limitations

This package was checked locally against PostgreSQL 17.10 with simulated Supabase Auth and Storage tables, Deno 2 and Chromium. The database suite includes a payment-handler-to-SQL test and real concurrent database sessions. HTTP responses from Paystack and Supabase were simulated. No live payment, real bank transfer or hosted deployment was performed. Test fixtures exist only in the test scripts. Production analytics read Supabase data. Download counts measure requests, not completed saves.

To reproduce the tests, use Node 24, a disposable PostgreSQL cluster with pgcrypto, and the development dependencies from `npm install`. Set up Playwright with `npx playwright install chromium` or set `CHROMIUM_PATH` to your own Chromium. Run `npm run test:browser` and `npm run test:edge`. For `npm run test:db`, use an isolated local cluster on 127.0.0.1 with port 54388 or set PGPORT. The script connects as postgres, creates and drops a temporary database and creates three cluster roles if absent. Use a disposable cluster only. The frontend itself needs no npm tools.

Official references include [Paystack initialization](https://paystack.com/docs/api/transaction/), [transaction verification](https://paystack.com/docs/payments/verify-payments/), [signed webhooks](https://paystack.com/docs/payments/webhooks/), [Supabase secrets](https://supabase.com/docs/guides/functions/secrets) and [Edge Function authorization](https://supabase.com/docs/guides/functions/auth).
