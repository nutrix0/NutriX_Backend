# ADR 0004: Per-user envelope encryption for health data

- Status: Accepted
- Date: 2026-12-22

## Context

Health answers (conditions, medications, pregnancy) are the most sensitive data NutriX holds.
Atlas encrypts disks, but a leaked backup, a database credential or an over-broad query would
still expose plaintext. The DPDP Act also requires reliable erasure, including from backups.

## Decision

- **Data keys:** each user gets a random 256-bit data key (DEK), stored in `user_keys`. The DEK is
  wrapped by a master key: `DATA_ENCRYPTION_MASTER_KEY` locally, a cloud KMS key in production
  behind the same `KeyWrapper` interface.
- **Ciphertext format:** sensitive fields are encrypted with AES-256-GCM, with a random 96-bit
  nonce and AAD `<userId>:<collection>.<field>`, stored as `v1.<nonce>.<ciphertext>.<tag>`.
- **Enforced by the database:** the `health_profiles` validator rejects documents with a
  plaintext `answers` field.
- **Erasure:** deleting the user's DEK erases their encrypted data everywhere (crypto-shredding).
- **Rejected alternative:** MongoDB Queryable Encryption / CSFLE. It ties the app to MongoDB's
  driver features and an Atlas tier, and these fields never need to be queried server-side.

## Consequences

- Encrypted fields can't be searched or indexed. Only derived, non-sensitive values (like
  `riskLevel`) are stored in the clear.
- Losing the master key loses all encrypted data, so it must be backed up in the secret manager
  and never rotated by replacement. Rotation means re-wrapping the DEKs.
