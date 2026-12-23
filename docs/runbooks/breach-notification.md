# Breach notification (CERT-In and DPDP)

**Needs counsel** for every timeline and form here before launch. This is the operational
checklist; counsel decides what is reportable and signs the notices.

## CERT-In (cyber incidents)

Under CERT-In's directions of 28 April 2022 (section 70B, IT Act), covered incidents must be
**reported to CERT-In within 6 hours of noticing them**. The listed types include data breaches,
data leaks, unauthorised access to IT systems or data, compromise of critical systems, identity
theft and attacks on applications, databases and servers.

1. As soon as an incident might be reportable, the incident lead tells the designated point of
   contact (**Needs counsel / founders**: name the CERT-In point of contact and register them).
2. Report via the CERT-In incident reporting form or email (`incident@cert-in.org.in`, check the
   current address on cert-in.org.in) with what is known; follow up as facts arrive. Don't wait for
   the root cause.
3. Keep the report, acknowledgements and all evidence with the incident record.

### Log retention (180 days)

The same directions require ICT system logs to be kept **for a rolling 180 days, within Indian
jurisdiction**, and produced to CERT-In on request.

What the code does and what operations must provide:

| Source                               | Where                 | Retention today                    | Action for production                                                          |
| ------------------------------------ | --------------------- | ---------------------------------- | ------------------------------------------------------------------------------ |
| API and worker logs (JSON, stdout)   | Platform log drain    | Platform default (often 7–30 days) | **Ship to a log store in India with ≥ 180 days retention** (see deployment.md) |
| Cloudflare request logs              | Cloudflare            | Plan dependent                     | Logpush to the same store, or keep via plan                                    |
| Atlas database access and audit logs | Atlas                 | Plan dependent                     | Download/stream to the log store                                               |
| Staff audit log (`audit_log`)        | MongoDB, hash-chained | Kept indefinitely (no TTL)         | Keep; counsel sets the end of retention                                        |
| Privacy audit (`privacy_audit`)      | MongoDB               | 3 years (TTL)                      | Counsel to confirm                                                             |
| Notifications inbox                  | MongoDB               | 180 days (TTL)                     | —                                                                              |
| Sign-in sessions (IP hash, device)   | MongoDB               | Until the session expires + 1 day  | Session events are in the API logs                                             |

Logs never contain passwords, tokens, health answers, email or phone numbers (pino redaction in
`src/core/logger.ts`). Client IPs appear in request logs (needed for CERT-In); the database stores
only keyed hashes of IPs.

## DPDP Act 2023 (personal data breaches)

On a personal data breach, the Data Fiduciary must notify **the Data Protection Board of India**
and **each affected Data Principal**. The DPDP Rules 2025 set the detail:

1. **Without delay**: an intimation to the Board with what is known (nature, extent, timing,
   location, likely impact).
2. **Within 72 hours** of becoming aware (or longer if the Board allows): a detailed report with
   the facts, cause, mitigation, the person responsible and the notices sent.
3. **Each affected user, without delay**, in clear language (English and Hindi), through their
   account (in-app inbox, email): what happened, when, what data, likely consequences, what we did,
   what they can do (change password, watch for phishing), and our contact for questions.

### Doing it with the product

- Find affected users: query by the affected collections/time window; never export more personal
  data than the investigation needs.
- Notify users: an admin **campaign** (Admin → Campaigns) with channel _in-app_ targeting the
  affected users plus a transactional email. Campaign push only reaches users who opted into
  offers, so breach notices must use the inbox + email, not push.
- Force sign-out for affected users if credentials or tokens may be involved (Admin → user →
  Sign out everywhere, or rotate the JWT key for everyone, see key-rotation.md).
- Record every notice in the incident record.

**Needs counsel**: Board submission channel and format, the wording of user notices, whether
processors (Atlas, Redis host, email provider) must notify us within a contractual window, and
the Grievance Officer contact to publish in the notices.
