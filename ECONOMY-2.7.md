# 2.7.0 release candidate 1 — staged economy migration

This is an isolated server candidate, not an instruction to deploy immediately.

## Implemented
- Observe changes to balances in accepted cloud saves. Logs are diagnostic net
  deltas, not verified earnings or grounds for an automatic ban.
- Server-owned donation calculation, mandatory auth, existing member, strict count
  and base revision. Debit ore and credit clan in a single database transaction.
- Persist receipts keyed by player and transaction ID. Retries return the latest
  save without reapplying a debit; conflicting payloads are refused.
- Preserve all other save fields including purchased heroes, gems, payment
  revisions and existing boss key state.
- Server-side leader-only building upgrades and building allowlist.
- Legacy donation API remains enabled by default for already published clients.
  The new endpoint is not wired into released clients yet.

## Deployment gates (do not skip)
1. Take a restorable restricted backup of saves, clans, profiles and payments.
   Record existing counts, revisions and aggregates; do not reset any account.
2. On a non-production PostgreSQL/Supabase instance, apply economy-v2.sql.
   Verify the transaction, concurrent revision conflicts, receipt uniqueness,
   public API denial, and integration with existing boss and payment triggers.
3. Build updated test clients for Pikabu, VK Play, Yandex Games and RuStore.
   For donations: sync current save, lock cloud writes, journal a stable tx ID
   and payload, submit donate-v2 with baseRev, apply returned authoritative save
   and clan, preserve local prefs, and resume the same tx on timeout/restart.
   No local debit/reward on online failures. Do not lose progress on conflicts.
4. Verify account recovery, old saves, offline play/resync, two devices, and
   platform-native payment or test purchase/duplicate webhook on each platform.
   Existing payment routes and purchase products are unchanged.
5. Roll out with ECONOMY_REQUIRE_V2 unset and monitor failures. Only after all
   supported clients implement the new protocol and upgrade path, enable
   ECONOMY_REQUIRE_V2=1. Never silently force it for an old published client.
6. Rollback: unset strict mode, keep receipts and committed saves intact. Never
   drop or undo successful debits or payment credits as part of rollback.

## Known limitations
Cloud clients still report rewards from gameplay and shops. The new donation
route checks the stored balance, but cannot prove that ore was earned legitimately.
Old donation clients still have the existing bypass while compatibility is on.
Full economy enforcement requires authoritative issuance/spending for resources,
energy, purchases, inventory, and battle rewards. Existing server tests use a
REST mock; real PostgreSQL and actual platform purchases have not been tested.
This is RC1 and must not be presented as complete anti-cheat protection.

## RC2 — authoritative action and battle pilot
- New endpoint POST /economy/action with {playerId, txId, baseRev, action}.
  Only explicitly configured synthetic IDs matching econ_test_* are enabled.
  Do not set ECONOMY_PILOT_IDS in production. Existing players are unchanged.
- Accounts must already have a saved baseline; activation never initializes or
  recalculates their balance. Pilot cloud uploads may change preferences only.
  No client-submitted currency, item, XP, reward, or progression mutation is
  accepted; unported operations are intentionally unavailable in this cohort.
- Shop product IDs are stable catalog IDs (chest_blue, ore_100, pot_s,
  clan_sparks_1000, pack_viking_leg etc.). Server calculates costs, rewards,
  and chest random values. No real-money grant is exposed in this endpoint.
- Upgrade, rank, scrap, talent/reset, equip/unequip, lock, team, skin, potions,
  energy refresh and elixir, daily reward, quest reward, gift (explicit eligibility),
  and event purchase all use the same persistent transaction receipts.
- Battle_start validates the selected stage, boss, lair, arena, or event squad
  and commits consumption before starting. Battle_finish uses the stored
  seed/snapshot and legal hero actions, including multi-wave event transitions
  and reserve swaps. Client-reported victory, damage, points, and reward
  quantities are ignored. A surrendered ordinary fight gets no reward.
- The authoritative save includes an active session; if the request times out
  retry with the same txId and exact payload. If a start receipt is returned
  after the session is finished, the latest save is authoritative and its
  active-session field must be checked before resuming.
- RPC has row locking, save-revision CAS, receipt insertion, and preservation
  of payment markers/owned heroes. Apply economy-v2.sql before
  economy-actions.sql on a staging database. Validate actual SQL triggers
  and row locks there; REST mock tests do not prove PostgreSQL behavior.

### Still required before production
- Implement actual client UI integration and action journaling on all platforms,
  including deterministic battle seed handling, tutorial recovery, offline
  migration, delayed saves, and restoring an active session. Existing client
  UI still uses the legacy paths. Do not enable the strict pilot for real users.
- Verify old receipt credits and payment reconciliation with real platform
  sandbox/production test purchases. VK/Pikabu legacy client-local grants and
  ad rewards require provider-confirmed fulfillment; no generic client grant
  endpoint is allowed. Preserve YooKassa/Yandex server credit mechanisms.
- Clan creation, clan activity chest, MVP reward, and outstanding event
  reward claims still require dedicated transactional integrations.
- Review timezone parity for daily rewards, event timing, and migrated
  timestamps, plus large inventories, offline progress, and existing saves.
- Before any live rollout, backup and provide a non-destructive reconciliation
  path, exercise realistic platform clients, and retain legacy access until
  all supported clients have upgraded.

RC2 remains a draft. No production deployment, migration, or player changes.

## RC3 — payment and reward pilot (still not production)
- Existing YooKassa and Yandex Games verification/credit RPCs remain unchanged.
- Pikabu: prepare a new signed developerPayload bound to player and product;
  verify purchase.getSignedData() (HS256) before any credit. Use signed
  purchaseId as a global provider receipt ID. New purchases only; a legacy
  receipt without our payload goes to reconciliation, never auto-consumption.
  Client must only consume a consumable after a successful durable credit.
  The actual product IDs hero_yarra and hero_pig are mapped to internal heroes.
- VK Play and VK Games: signed notifications persist before acknowledging.
  Failed writes are retryable, and startup waits for order loading. For the
  configured staging accounts, mark new orders server_v3 and reconcile only
  those. Lock order and save in one transaction, insert a durable receipt and
  credit the canonical catalog. Old pending or delivered orders are NEVER
  automatically reclassified or credited twice. Legacy pending/ack APIs remain
  for old orders. Refunds before delivery are not credited; already delivered
  refunds are recorded for manual reconciliation (no automatic deletion of
  heroes, items or progress).
- New payment revisions and purchased hero IDs are protected on subsequent
  cloud writes. An old save receives stale rather than erasing a credit.
- Ads: explicit synthetic test allowlist; one active ticket, server-selected
  reward, cooldown, expiry, server daily limits and idempotent transactions.
  Client must wait for SDK success callback. This is bounded **client-attested**
  proof, not signed proof of viewing. Official Pikabu/Yandex Games APIs expose
  client callbacks; Yandex Mobile Ads explicitly lacks server-side reward.
  Do not advertise this as fully cheat-proof. Keep existing ad caps and flow
  until clients migrate. VK Play remains a daily gift instead of ads.
- Clan creation, activity chests and MVP chest are now transactional pilot
  actions. Clan creation debits 100 gems only if the clan row is inserted.
  Activity claim locks clan/save and checks thresholds and prior claims.
  MVP checks the server winner and preserves old weekly claim markers.
  Existing legacy donation/boss rewards are retained.

### Payment migration gates
1. Apply payments-v3.sql after RC1/RC2 SQL on an isolated database. Inspect
   existing PostgreSQL triggers, permissions, and replay/concurrency tests.
2. Keep PAYMENT_V3_STAGING unset on production. In staging only, configure
   PAYMENT_V3_IDS with specific platform test accounts. Do NOT activate while
   an old client can initiate/claim a purchase for the same account.
3. Before a production cutover, drain and reconcile historic pending VK and
   Pikabu orders using platform receipts + saved paidOrders/history. Ambiguous
   legacy receipts need manual review; never consume or auto-regrant them.
   For VK Games wait for old in-flight payment dialogs to settle before marking
   new notifications server_v3. Plan a durable per-account cutover state before
   enabling any real account.
4. New client must apply the latest server save and revision, never grant goods
   locally. Particularly add _payCreditRev comparison to startup/restore,
   journal pending claim, and retry after timeout. Keep older builds unchanged
   until approved upgrade path. Do not mix local and server grants.
5. Verify in platform test modes: Pikabu signed receipt shape and consumable
   recovery, VK Play payment notification amount/currency semantics, VK Games
   charge/refund, YooKassa successful purchase/receipt history, Yandex signed
   purchases. Complete real end-to-end testing before switching production.
6. Retain all receipts and save rows on rollback; reconcile new server_v3 orders
   with the updated protocol, never mark them as legacy.

RC3 tests run against a REST mock, not real provider transactions or PostgreSQL.
No live settings, payment credentials, platform catalogs or player data changed.
