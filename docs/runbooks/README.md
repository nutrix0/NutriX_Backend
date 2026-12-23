# Runbooks

Procedures for operating the NutriX API in production. Keep them short enough to follow at 3 a.m.
Items marked **Needs counsel** must be confirmed by qualified Indian counsel before launch; the
timelines quoted come from the regulations as we understand them, not legal advice.

| Runbook                                       | When                                                       |
| --------------------------------------------- | ---------------------------------------------------------- |
| [Incident response](incident-response.md)     | Anything user-visible is broken, or a security event       |
| [Breach notification](breach-notification.md) | Personal data may have been exposed (CERT-In, DPDP)        |
| [Backup and restore](backup-restore.md)       | Data loss, corruption, restore drills                      |
| [Deploy and rollback](deploy-rollback.md)     | Every release                                              |
| [Key rotation](key-rotation.md)               | Scheduled rotation, or a secret may have leaked            |
| [Operational playbooks](playbooks.md)         | Redis loss, webhook replay, AI kill switch, SMTP, Razorpay |

Related: [security](../security.md), [resilience](../resilience.md),
[performance](../performance.md), [deployment](../deployment.md), [privacy](../privacy.md).
