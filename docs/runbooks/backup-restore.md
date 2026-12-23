# Backup and restore

## What is backed up

| Data                                   | Where                 | Backup                                                                  |
| -------------------------------------- | --------------------- | ----------------------------------------------------------------------- |
| Everything users own, content, billing | MongoDB Atlas         | Atlas Cloud Backup: continuous (PITR) + scheduled snapshots             |
| Rate limits, revocations, queues       | Redis                 | Not backed up (rebuildable; see playbooks.md#redis-lost)                |
| Secrets                                | Platform secret store | The store's version history + an offline copy of the master key (below) |
| Code, migrations, content JSON         | Git                   | GitHub                                                                  |

**The `DATA_ENCRYPTION_MASTER_KEY` is part of the backup.** Health answers and staff TOTP secrets
are encrypted with per-user keys wrapped by it: a database restore without the matching master
key restores ciphertext nobody can read. Keep an offline, access-controlled copy of every master
key that was ever live (with its `DATA_ENCRYPTION_KEY_ID`) for at least as long as the oldest
backup.

## Atlas configuration (production)

- Cluster tier M10+ in `ap-south-1` with **Continuous Cloud Backup** enabled (PITR window ≥ 7 days;
  longer if the plan allows).
- Snapshot schedule: every 6 hours retained 2 days, daily 7 days, weekly 4 weeks, monthly 12
  months. Enable a cross-region copy (e.g. `ap-south-2`, Hyderabad) to stay in India.
- Backup compliance policy on (prevents deleting backups by accident or by a compromised account).
- Alerts on backup failure and when the PITR window shrinks.

## Point-in-time restore (Atlas)

Use when data was deleted or corrupted at a known time (bad migration, faulty job, malicious act).

1. Declare an incident ([incident-response.md](incident-response.md)); stop the cause (roll back,
   pause the worker, revoke credentials).
2. Find the last good moment: logs (request ids, job runs), Atlas oplog-based metrics, audit log.
3. **Restore to a new cluster, never over production**: Atlas → Cluster → Backup → Restore →
   _Point in Time_ → choose the timestamp (UTC) → target a new cluster in the same project.
4. Verify the restored cluster (counts, a few known users, `migrate:status`, the audit log hash
   chain `GET /v1/admin/audit/verify` against it from a staging API).
5. Choose:
   - **Partial repair** (usual): export only the affected documents/collections from the restore
     (`mongodump --uri <restore> --db <db> --collection <c> --query '{...}'`) and merge them into
     production with a reviewed script. Users keep what they did since.
   - **Full cut-over** (catastrophic loss): put the maintenance banner up, stop API and worker,
     point `MONGODB_URI` at the restored cluster (or restore into production in Atlas), run
     `migrate:status`, start the worker then the API. Writes since the restore point are lost:
     offline-first apps re-sync what they still hold (syncs are idempotent).
6. Account deletions done after the restore point must be **re-applied** (DPDP: an erased account
   must not reappear): re-run deletions using `deletion_records` from production (proof-of-erasure
   records) before reopening.
7. Delete the temporary cluster after the incident (it holds personal data).

## Restore drill (quarterly)

Goal: prove that a backup can be restored and is complete, and measure how long it takes (RTO).

### Production drill (Atlas)

Restore the latest snapshot to a temporary cluster, then run the count check below against both
clusters and compare; open the restored data with a staging API. Record date, snapshot time,
restore duration, count differences and who ran it. Delete the temporary cluster.

### Local drill (test stack, no external services)

Run against the isolated stack (`scripts/test-stack.sh up`), never against Atlas:

```bash
S=nutrix-stack-mongo1-1
# 1. counts before
docker exec $S mongosh --quiet NutriXStack --eval '
  db.getCollectionNames().sort().forEach(c => print(c, db[c].estimatedDocumentCount()))' > before.txt
# 2. dump (gzip archive, consistent with --oplog on a replica set)
time docker exec $S mongodump --db NutriXStack --gzip --archive=/tmp/drill.gz
# 3. restore into a new database on the same replica set
time docker exec $S mongorestore --gzip --archive=/tmp/drill.gz \
  --nsFrom 'NutriXStack.*' --nsTo 'NutriXDrill.*' --drop
# 4. counts after, compare
docker exec $S mongosh --quiet NutriXDrill --eval '
  db.getCollectionNames().sort().forEach(c => print(c, db[c].estimatedDocumentCount()))' > after.txt
diff before.txt after.txt && echo "counts match"
# 5. indexes restored (unique and TTL indexes matter)
docker exec $S mongosh --quiet NutriXDrill --eval 'db.users.getIndexes().length'
# 6. clean up
docker exec $S mongosh --quiet NutriXDrill --eval 'db.dropDatabase()'
docker exec $S rm /tmp/drill.gz
```

#### Last local drill

2026-12-24, isolated test stack (3-node replica set in Docker, one 20-core host), data left by
the load tests: **60 collections, 88,902 documents** (1,610 users), gzip archive 11 MB.

| Step                    | Time   | Result                                      |
| ----------------------- | ------ | ------------------------------------------- |
| `mongodump`             | 2.3 s  | 11 MB archive                               |
| `mongorestore` (new db) | 10.8 s | all 60 collections                          |
| Count check             | —      | every collection's count matches            |
| Index check             | —      | 185 / 185 indexes (unique and TTL included) |

Scale this by data size for production: restore time grows roughly linearly with documents and
index builds; an Atlas snapshot restore of a few GB takes minutes, a PITR restore longer. Measure
it in the first production drill and set the RTO from that (**target: under 1 hour**, RPO: minutes,
from continuous backup).
