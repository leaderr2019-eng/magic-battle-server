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
