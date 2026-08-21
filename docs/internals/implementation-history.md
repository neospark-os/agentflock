# Architecture and implementation history

This contributor material is intentionally separate from the first-use README.

AgentFlock was developed in milestone-sized layers:

1. Runtime validation: Herdr round trips, interruption, coordinator validation,
   pause-safe ownership, and crash-recovery races.
2. Durable engine: SQLite journal, nonce-bound artifacts, idempotent verdict
   consequences, reconciliation, and mechanical clean predicates.
3. Real runtime: dedicated Herdr sessions, persistent identities, independent
   evidence, egress redaction, dirty-tree protection, and control sockets.
4. Benchmark and control: false-clean-focused replay suite, shadow → supervised
   → auto promotion, durable cadence, approvals, content binding, and audits.
5. Web and flocks: persistent supervisors, local token-gated UI, multi-group
   parents, plugin packaging, and end-to-end restart journeys.

The load-bearing invariants are:

- Herdr owns terminals; AgentFlock uses it only through the runtime adapter.
- Terminal state is observational, never the completion protocol.
- Agents publish nonce-bound artifacts; the orchestrator hashes and accepts each
  independently and once.
- The coordinator advises or vetoes but cannot declare completion.
- Completion requires reviewer CLEAN, verification success, no blockers,
  allowed paths, matching nonces, and no reviewer mutation.
- Ambiguous dispatch becomes human review, never an automatic resend.
- Approvals are append-only, content-bound, auditable, and replay-safe.
- Auto mode requires benchmark provenance and zero false-clean results.

Historical plans remain in [`plans/`](plans/) for contributors tracing a
specific design decision or migration. They are archived implementation records,
not current user documentation.
