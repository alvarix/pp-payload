# Doc 23 — LLM Spec — Stripe Capture Completeness

**Status:** Implementation complete — awaiting Alvar's test + approval
**Date:** 2026-11-22

---

## For dummies

Every time someone pays you through Stripe, a record should appear in the CRM. Before this pass, that only happened in two cases: the customer finished the website intake form, or a POS tap where an email was collected. Two kinds of payments silently produced nothing: (1) a POS tap where no email was entered (like a Tap-to-Pay sale with a typed-in custom amount), and (2) an online payment where the customer paid but never submitted the intake form.

Now three things happen:

1. A POS tap with no email still creates a record. The record links to one shared "walk-up" client called `pos-walkup@petportraits.ink` — no fake emails per sale.
2. Online payments get their own webhook. The moment Stripe says "paid", a stub record exists — even if the customer never touches the intake form.
3. If the customer later submits the intake form anyway, the form fills in the stub that already exists. No duplicate.

There is also a script that reads your whole Stripe history and prints every charge that has no CRM record. It can create those missing records when you tell it to.

To verify locally before deploying:

```bash
npx tsc --noEmit                 # type check
npx vitest run --config ./vitest.config.mts   # unit tests (no DB needed)
node --env-file=.env scripts/reconcile-stripe.mjs   # dry-run report vs live DB
```

---

## Incident

`pi_3UeJm9KsvaxLGOVJ2nHV3Ojl` — USD 163.31, Tap-to-Pay on the Stripe phone
app, key-in custom amount, no product chosen, **no email and no customer
attached**. Stripe delivered `payment_intent.succeeded` at 2:17:56 PM. The
POS webhook received it and deliberately skipped it: all three event paths
required an email, and none existed. The free-form amount was not the
cause — the missing email was.

## Root causes

| Cause | Effect |
| --- | --- |
| `extractPosPayment()` returned `null` when no email | Email-less card_present charges captured nothing |
| No `checkout.session.completed` handler | Online payments depended entirely on the customer submitting `/intake` |
| No reconciliation in `/api/intake` | A form submission after a webhook stub would have created a duplicate Job |

## Regression incident 2026-12-05 — POS emails lost to the walk-up stub

**Reported by Alvar:** "client emails are no longer being recorded in emails or crm." All POS
sales from 2026-12-05 (~8) — including `lokiyellowlab@gmail.com`
(`pi_3UjQNRKsvaxLGOVJ27MXQF6W`) — recorded as `pos-walkup@petportraits.ink`
(jobs 497–503, all linked to placeholder client 619).

**Root cause — an event-order race this pass created.** For an emailed POS sale,
Stripe fires `payment_intent.succeeded` **at the tap**, before the customer
types their email. The old code returned `null` for email-less PIs and waited
for `customer.updated` (which carries the email). This pass made email-less PIs
create the walk-up stub immediately. The later `customer.updated` then hit the
dedupe — `duplicate: true` — and **skipped**, so the real email never landed.
The dedupe built to prevent duplicates ate the enrichment event. Verified in
Stripe: all 7 PIs carry a customer + `receipt_email`/customer email.

**Fix — dedupe with strictly-better data must UPGRADE, not skip.**
`capturePaymentStub()` now checks, in the dedupe branch, whether the existing
job is linked to the walk-up placeholder and the incoming event carries an
email — if so, it relinks the job to a find-or-created real client (and
back-fills `stripe_customer_id`), returning `relinked: true`. `CaptureResult`
gains `relinked`. `scripts/reconcile-stripe.mjs` gains `--relink-walkup`
(dry-run report; `--backfill` applies) to repair the 7 existing records, plus
a test-key warning (`sk_test_` keys see only test-mode objects — live PIs
read as `resource_missing`, which is exactly what the diagnosis run showed).

**Expected results after the fix + repair:** a POS tap creates the stub
immediately (walk-up if no email yet); the email event upgrades it in place;
no duplicate job is created; the 7 walk-up jobs from 2026-12-05 relink to real
clients after running the repair; future emailed POS sales record the real
email in both CRM and the admin notification.

## Changes

| File | Change |
| --- | --- |
| `src/lib/stripe-capture.ts` (new) | Shared capture: `capturePaymentStub()`, `findJobByStripeIds()`, `extractCaptureFromSession()`, `resolveJobType()`, `resolveDeliveryMethod()`, `WALKUP_CLIENT_EMAIL` |
| `src/lib/stripe-pos.ts` | `PosPaymentData.email` is now `string \| null`; `extractPosPayment()` no longer skips email-less charges |
| `src/app/api/stripe/pos/route.ts` | `createPosRecord()` delegates dedupe/client/stub to `capturePaymentStub()`; walk-up fallback for `email === null` |
| `src/app/api/stripe/checkout/route.ts` (new) | `checkout.session.completed` (paid only) → stub Job, `source: website`, secret `STRIPE_CHECKOUT_WEBHOOK_SECRET` |
| `src/app/api/intake/route.ts` | Reconciliation: finds a Job by `stripe_payment_intent_id` / `stripe_checkout_session_id` and updates it instead of creating a second Job |
| `src/migrations/20261122_000000_unique_stripe_payment_intent.ts` (new) | Unique index on `jobs.stripe_payment_intent_id` — DB backstop for the webhook/form create race |
| `scripts/reconcile-stripe.mjs` (new) | Scans all Stripe succeeded charges, reports missing, `--backfill` creates them |
| `src/lib/__tests__/stripe-capture.test.ts` (new) | 9 unit tests: session extraction, job-type/delivery resolution, walk-up constant |
| `src/lib/__tests__/stripe-pos.test.ts` | Updated: email-less charge now returns data (email `null`), not `null` |

## Design decisions

1. **One shared walk-up client, not per-payment fake emails.** A fake email
   per sale (`unknown-pi_xxx@…`) would fragment the CRM into single-use,
   unmergeable clients. All email-less sales link to
   `pos-walkup@petportraits.ink`, which is forced to
   `marketing_consent: false`, `marketing_status: never_asked`,
   `consent_basis: none` — the placeholder can never receive marketing email.
2. **Separate checkout endpoint.** `/api/stripe/checkout` is its own route
   with its own signing secret, so a bug in online capture cannot break POS
   capture (and vice versa). Same shared lib underneath.
3. **Dedup, then unique index, then 23505 catch.** `capturePaymentStub()`
   checks by PI id / session id first (covers retries); the DB unique index
   catches the concurrent-create race; the catch re-fetches and reports
   `duplicate: true` so a webhook never 500s on the race.
4. **Fail-open stays.** Webhooks return 2xx for anything except a bad
   signature (400). A capture exception returns 500 so Stripe retries — safe
   because dedupe.
5. **No `charge.succeeded` handling.** `payment_intent.succeeded` /
   `checkout.session.completed` are sufficient; adding charge-level events
   would only invite double-counting.

## Backfill procedure (the missing $163.31 and any others)

```bash
# 1. dev server running, from repo root:
node --env-file=.env scripts/reconcile-stripe.mjs            # report only
node --env-file=.env scripts/reconcile-stripe.mjs --backfill # create missing
# 2. single PI:
node --env-file=.env scripts/reconcile-stripe.mjs --pi=pi_3UeJm9KsvaxLGOVJ2nHV3Ojl
node --env-file=.env scripts/reconcile-stripe.mjs --backfill --pi=pi_3UeJm9KsvaxLGOVJ2nHV3Ojl
```

`STRIPE_SINCE=<unix>` limits the scan to charges created after a timestamp.
The script requires `PAYLOAD_EMAIL` / `PAYLOAD_PASSWORD` for REST auth (in
`.env`). Backfilled Jobs carry the note
`[POS sale — backfilled by reconcile script]` (or Website payment) so they
are distinguishable from live-captured ones.

## Stripe dashboard + Vercel checklist (manual, Alvar)

1. Stripe Dashboard → Developers → Webhooks → **Add endpoint**:
   `https://portal.petportraits.ink/api/stripe/checkout`
   - Event: `checkout.session.completed`
   - Reveal signing secret → set `STRIPE_CHECKOUT_WEBHOOK_SECRET` in Vercel
     (Production + Preview).
2. Confirm the existing `/api/stripe/pos` endpoint's events still include
   `payment_intent.succeeded`, `customer.updated`, `invoice.updated`.
3. Deploy, then verify with the Stripe CLI:

```bash
stripe trigger checkout.session.completed   # expect delivery 200 in Stripe's log
```

The sample event is not a real paid sale, so it likely creates **no** Job —
the point is confirming the signature is accepted (200, not 400/500). Real
capture is proven by the next genuine payment or by the reconcile scan.

4. Apply the migration (direct DATABASE_URL, not the pooler):

```bash
./db-backups/db-backup.sh   # backup FIRST
psql "$DIRECT_DB_URL" -c "SELECT stripe_payment_intent_id, COUNT(*) FROM jobs \
  WHERE stripe_payment_intent_id IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1;"  # must be 0 rows
pnpm payload migrate
```

If the duplicate check returns rows, stop — reconcile manually first; the
unique index will fail to build.

> Click-by-click versions of every step in this checklist live in
> [`docs/023--usr--spec.md`](023--usr--spec.md) — use that as the working
> checklist.
## Steps taken (execution log)

Chronological record of what was actually done, with the observed result of
each step. "Expected" is what the plan said should happen; "Result" is what
was measured.

| # | Step | Expected | Result |
| --- | --- | --- | --- |
| 1 | Backup (`./db-backups/db-backup.sh`) | Non-empty dump in `db-backups/` | ✅ Done by Alvar (2026-11-22) |
| 2 | Target + `migrate:status` | Port 5432; 17 applied; only `20261122_...` pending | ✅ Observed exactly that (17 Yes, 1 No) |
| 3 | Duplicate pre-check (SQL) | 0 rows | ❌ **1 duplicate found** — `pi_3UXAmtKsvaxLGOVJ2idX2Y5s` on jobs 477 + 478 |
| 3a | Investigate the duplicate | One real sale, double-submitted | ✅ Same client (605), same session (`cs_live_b1mc...`), same $75, pet Guthrie; 478 has personality + 5 photos, 477 has neither |
| 3b | Resolve: delete 477 (Alvar approved) | 1 row deleted; pre-check clean | ✅ `DELETE 1` returned; cascade took 477's pet + payment entry; pre-check 0 rows; 478 verified intact |
| 4 | `pnpm payload migrate` | Index created, migration recorded | ✅ Done by Alvar; verified: `jobs_stripe_payment_intent_id_unique_idx` in `pg_indexes`, newest `payload_migrations` row = `20261122_000000_unique_stripe_payment_intent` |
| 5 | Stripe webhook registration + Vercel secret | Endpoint `/api/stripe/checkout` live | ⏭ **Deferred by Alvar** — the endpoint exists in code but Stripe doesn't know its URL; online-payment auto-capture (pay-but-never-submit-the-form) stays off until done. Nothing breaks in the meantime; POS capture + intake reconciliation + backfill script all work regardless. Revisit: any time, 10 min, see `023--usr--spec.md` steps 4–5 |
| 6 | Commit + deploy | `feat(stripe): ...` pushed, Vercel deploy | ✅ Committed + deployed by Alvar as `bf2007c` (2026-11-22 evening). **Deployed the walk-up bug with it** — see the regression section below |
| 7 | Smoke test (`stripe trigger checkout.session.completed`) | Delivery 200 | ⏳ Blocked on 5 (endpoint not registered) |
| 8 | Backfill `pi_3UeJm...` + full-history scan | 1 missing (the $163.31); then 0 | ⏳ Pending — script + migration are ready |
| 9 | **2026-12-05 regression discovered** (Alvar): all ~8 POS sales that day recorded as `pos-walkup@` — client emails lost | Emails recorded per sale | ❌ Jobs 497–503 all on placeholder client 619, including `lokiyellowlab@gmail.com` (`pi_3UjQNR...`). Event-order race — see "Regression incident 2026-12-05" section |
| 10 | Fix: relink-on-dedupe in `capturePaymentStub()` + `relinked` flag | Later email event upgrades the walk-up stub | ✅ Code done + unit-tested (19 passing in the two stripe suites); 141/141 full suite; `tsc` clean. **Awaiting commit + deploy** |
| 11 | Repair data: `--relink-walkup` script mode | 7 jobs relinked to real clients | ⏳ Ready — **requires the LIVE Stripe key** (`sk_live_...`); local `.env` holds a test key (verified: live PIs read `resource_missing`). Alvar runs it — see usr spec step 7 |

## Verification

- `tsc --noEmit` clean (re-verified 2026-12-05 after the relink fix).
- `vitest` full suite: **141/141 passing across 13 files** (2026-12-05),
  including 19 in the two stripe suites — 4 new tests cover the relink path:
  relink on later email, duplicate stays when job already has a real client,
  duplicate stays when no email arrives, and plain create when no job exists.
- Reconcile script dry run against live DB: to be run by Alvar (needs
  `PAYLOAD_*` credentials + Stripe key).
- E2E webhook test is manual (Stripe CLI trigger) — see checklist above.
- The 2026-12-05 regression itself was verified by direct DB inspection
  (7 walk-up jobs) + Stripe API cross-check (all 7 PIs carry a customer
  email).

## Confidence assessment — will this break anything?

**Degree of confidence: high.** This change is additive: no collection schema
fields changed (no `push` anyway — `push: false`), no dashboard or frontend
component touched, and every pre-existing code path keeps its previous
behavior for its previous inputs. The two behavior changes (email-less POS
capture, intake reconciliation) are the point of the pass, and both are
behind dedupe.

**Evidence.** `tsc --noEmit` clean. Full integration suite: **137/137 passing
across 13 files** (not just the new units), including `intake-route.int.spec.ts`,
which exercises the changed `/api/intake` paths (forged-field rejection,
server-side Stripe verification). Unit tests for the changed libs: 15/15.
The e2e suite was **not** run: it covers dashboard, frontend pages, and
`/api/intake/events` — none changed — and it boots a dev server against the
production-linked database. The changed webhook routes have no e2e
coverage by design; their smoke test is the Stripe CLI trigger in the
checklist.

### What this does NOT touch

| System | Status |
| --- | --- |
| Database schema (columns/tables) | Unchanged — migration adds an index only |
| Dashboard / frontend pages | Unchanged |
| `/api/intake` without a Stripe session | Byte-identical behavior (existingJob null → create, same data) |
| POS `customer.updated` / `invoice.updated` paths | Same logic, same fields, now through the shared dedupe |
| Emails | Unchanged except POS walk-up replyTo (open question 1) |
| Marketing export | Placeholder client is `never_asked` + `consent: false` + basis `none` — filtered out by `isSendable()` |

### Ranked failure points (most → least likely) and recovery

1. **Stripe/Vercel misconfiguration (manual steps 1–2).** The most likely
   failure, and the same class as June's incident: wrong secret value, wrong
   scope, typo'd URL → every delivery 400/500s. **Recovery:** Step 4's smoke
   test catches it the same day (400 = secret mismatch — redo step 2). For
   anything already lost: Stripe Dashboard → endpoint → deliveries →
   **Resend**, or run the reconcile script, which backfills from history.
   Nothing is permanently lost while Stripe retains the events.
2. **`pnpm payload migrate` hangs.** Known issue: the Payload CLI hung on the
   2026-10-21 migration (CHANGELOG §2026-10-21); SQL was executed manually and
   the `payload_migrations` row inserted. If it hangs again: kill it, run the
   migration's two statements (`CREATE UNIQUE INDEX …`; insert into
   `payload_migrations`) in one transaction in the Supabase SQL editor,
   following that documented precedent. **Impact if skipped:** only the race
   backstop is missing; code-level dedupe still holds for sequential events.
3. **Migration fails on pre-existing duplicates.** Postgres aborts the index
   build if two Jobs share a PI id. **Recovery:** the pre-check query in step 3
   surfaces them first; if rows appear, stop and tell the agent — merge/delete
   manually, rerun. App is unaffected either way (the index is additive).
4. **Email-less POS sales start appearing (intended behavior change).**
   Walk-up sales now create Jobs linked to one shared placeholder client.
   "Failure" would be operator confusion, not a break. **Recovery:** none
   needed; unwanted Jobs are deletable in admin (no cascade — placeholder
   client deletion is blocked only while linked Jobs exist).
5. **Intake reconciliation overwrites stub fields.** The update sets notes,
   pets, status, client — intended. One nuance: `payment_methods` is set to
   the form's single `website` entry, replacing a stub's `pos` entry in the
   rare cross-path (see 6) — same money, possibly wrong method label.
   **Recovery:** `payment_methods` is human-editable in admin.
6. **Online wallets may be labeled `source: pos`.** Apple Pay / Google Pay
   report `payment_method_details.type: card_present`, so a
   `payment_intent.succeeded` delivery to `/api/stripe/pos` creates a
   pos-labeled stub for an online wallet payment. The subsequent
   `checkout.session.completed` to `/api/stripe/checkout` dedupes — no
   double record, only a possible mislabel. **Recovery:** relabel `source`
   in admin if it matters; low frequency.
7. **Reconcile `--backfill` writes to the production DB.** Intended (real
   sales), but it also records charges later refunded (`paid=true` includes
   refunded). **Recovery:** dry-run default + manual review of the printed
   list before backfilling; unwanted Jobs are deletable; reruns are safe
   (deduped by PI).
8. **The 23505 catch misses.** If Payload wraps the unique-violation error
   so `code` isn't visible, `capturePaymentStub` rethrows → webhook 500 →
   Stripe retries → the retry's dedupe check finds the first record and
   returns `duplicate`. **Recovery:** automatic by convergence.

### Honest limits (unchanged by this pass)

- Refunds/disputes: stubs stay `stripe_payment_status: paid` — out of scope.
- No automated alerting if a webhook silently stops being delivered — the
  reconcile scan is the audit; open question 2 covers scheduling it.
- The `customer.updated` 120-second window is kept as-is: still the primary
  path for emailed taps; email-less taps now have the fallback they lacked.

## Related fix — the recurring "New intake: Fluffy" emails

**Root-caused 2026-11-22, same day.** Alvar reported receiving an email every
couple of weeks: `New intake: Fluffy (Mallory Forger)`, a fake-looking name.

**Diagnosis.** Not a spammer, not a repeat visitor: it was the test suite
emailing for real. `tests/int/intake-route.int.spec.ts` POSTs a fixture
(`Mallory Forger` / `mallory@example.com` / pet `Fluffy` — deliberate
attacker-themed names for the forged-fields test) through the real route
handler. The route's `payload` and `stripe` dependencies are mocked, so
nothing touches production data (verified: 0 rows for `mallory@example.com`
or `real@example.com` in `clients`). But `@/lib/email` was **not** mocked, so
`sendIntakeNotification()` made a real Brevo API call with the real key from
`.env` → a genuine email to admin `hi@pets.ink` on every `pnpm test:int`
run. The email Alvar received at 2026-11-22 09:54 AM matches that morning's
full-suite run at 09:54:35.

**Fix.** One mock in the spec:

```ts
vi.mock('@/lib/email', () => ({
  sendIntakeNotification: vi.fn(async () => {}),
}))

``` 

**Verified.** 4/4 tests pass, run time 1.4s → 20ms (the real HTTP call is
gone). Also audited for the same leak: `tests/int/lib/email.int.spec.ts`
stubs global `fetch` (clean); e2e specs intercept all intake routes in-browser
(clean); `api.int.spec.ts` touches no email path (clean).

**Expected result from here on:** no more Fluffy emails — not because
something was suppressed, but because the test no longer sends anything.

## Out of scope

- Refund handling (`charge.refunded`) — stubs keep `stripe_payment_status: paid`.
- Merging a walk-up stub into a real client when the identity is discovered
  later (manual today: reassign the Job's `client` in admin).
- Automated alerting on reconcile diffs (the script is run on demand).