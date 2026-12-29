# Simulated TradeNote journal replacement

Scope: local loopback MongoDB 127.0.0.1:27028, logical database `tradenote`,
one simulated #28582 journal only. Never manipulate live brokerage history.

Run verify first. Before replace, stop only the TradeNote app launch agent
(`launchctl bootout gui/<uid>/com.local.tradenote.app`), keep MongoDB running.
Replacement checks the app is unloaded, no other Mongo client is connected,
private same-volume backup/database directories, 16 GiB reserve, and acquires
a private exclusive maintenance lock. Do not restart the app during this work.

The durable backup is exact BSON EJSON, including previous account bytes.
The private swap journal records backup SHA, exact user and account SHA,
stage/old collection names before the first rename. Old collection is retained.
All collections and accounts must be independently checked against that journal;
never overwrite a collection or account that does not match the exact simulation.

If interrupted, keep the app stopped and the maintenance lock intact. Check
that its PID has exited and no other database client is connected. Verify backup
bytes/hash, old collection's exact document identity (using the BSON backup),
and new stage's exact per-campaign and flat execution receipts. Determine state:

- `trades` still equals old backup, account is old: no swap occurred; preserve
  any stage, no journal data change required.
- `trades` missing, old collection equals backup, stage verifies new, account old:
  rename old to `trades`; preserve stage; account unchanged.
- `trades` verifies new, old collection equals backup, account old: rename new
  `trades` back to the exact vacant stage name; rename old to `trades`.
- `trades` verifies new, old exact, account new: if private exact import marker
  exists, the swap completed; verify all new data and leave untouched. Otherwise
  roll back: compare-and-swap exact new accounts to old backup accounts, move
  new `trades` to vacant stage, rename old to `trades`.
- Any other state or failed compare-and-swap, unexpected collection/account,
  conflicting stage name, or missing/altered backup: HOLD; preserve all files
  and collections, no automatic overwrite.

Only remove the stale maintenance lock and restart the launch agent after the
selected terminal state is independently verified. Keep old collection and
backup as rollback evidence; no automatic dropping. Never log credentials.
