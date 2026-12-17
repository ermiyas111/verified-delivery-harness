# Verified Delivery Harness — work in progress

This repository contains a **partial implementation**. Halden delivery and release paths have only been tested against local mocks; they are not verified for a live shift.

## What exists

- A relay worker implementing Factory front-door dispatch, durable request and order deduplication, and release/change reporting. The contract-check scenario uses a stub.
- An MCP client and a read-only relay inspection command. The client refuses cleartext remote endpoints and HTTP redirects, so bearer credentials are not forwarded through redirects.
- Halden discovery validates the world tool inventory, asks the four personas about policy and unresolved precedence, and reads the practice returns policy. The answers, tool schemas, and unresolved defaults are persisted in the local database. Discovery alone does not authorize deployment.
- For an unknown client, discovery uses the world's stakeholder IDs, roles and available policy tools. It stores a run-scoped, revisioned mold containing the brief, sources, topic-grouped answers, unverified rules, reasoning and fail-closed defaults. These records are evidence, not executable policy.
- A Halden adapter for single-line returns, an approval journal, and a webhook dispatcher with locally mocked tests. It can select a uniquely identified line from a multi-item order; returns involving multiple identified lines are handed to a person. Money calls use stable idempotency keys and check remaining line balances. Transient world errors are retried only for reads or keyed mutations.
- A deterministic Halden policy evaluator for one returned line, operating on structured facts and integer cents.
- Tests for the worked examples and policy boundaries.

## Try it

Node.js 22.13 or later is required. Set `SIM_HOURS_URL` and `SIM_HOURS_RELAY_KEY` in your environment or a local `.env` (see [.env.example](.env.example)). Never commit secrets.

```sh
npm test
SIM_HOURS_URL=https://simhours.10academy.org npm run relay:worker
```

Keep the worker running in that terminal while using **Check health**, **Check contract**, or starting the `factory-contract-check` scenario. Stop it with Ctrl-C; shutdown may wait for the current long poll. Run only one worker per endpoint and database. Logs include each relay message's receipt, acknowledgment, handling, and reply.

The worker stores state under `.data/factory-relay.sqlite`, including run credentials and request payloads. The directory is git-ignored; protect it like a secret. Do not delete it while a run is active. Set `HARNESS_DB_PATH` to choose another database.

Unknown clients are discovered but not built or deployed: a verified, deterministic adapter is still required. The harness has no unknown-client code or commit generator, including before Friday 06:00 UTC. Known Halden policy evaluation remains versioned and deterministic; stakeholder answers are not automatically treated as authorization.

Post-change deliveries wait for a known pending change to finish reporting live. Changes for one product are serialized, and older tickets use the recorded release active at their first recorded ticket time. A delivery that arrives before the change order itself cannot wait for an unknown change. If a change fails, the previous release is restored and affected deliveries are recorded as deferred for manual review; they are not automatically resumed.

The Halden change parser only accepts the known holiday-order text and its concise test equivalent (45-day window for November 15–December 31 deliveries, 10% late-credit bonus and $150 approval threshold). Other wording or policy updates fail closed and need an implemented, verified policy adapter.

To inspect the relay without consuming messages:

```sh
SIM_HOURS_URL=https://simhours.10academy.org npm run relay:inspect
npm run relay:inspect
```

The inspection command only initializes the relay MCP connection and lists tools; it does not poll, acknowledge, or respond to messages. The included relay URL is the host provided for this project, not an automatic trust decision for other deployments.

## Important policy ambiguity

The holiday example offers $167.20 credit on a $160 item, while R6 says a credit cannot exceed the remaining amount paid. The evaluator preserves the stated **offer**, but caps any issued credit at the remaining paid amount. A gift recipient's credit-only rule also conflicts with the replacement-first and shipping-refund rules in some cases; those require clarification.

## Still required before a live run

The Halden adapter uses conservative pattern matching on ticket text and optional structured details. Missing identification or an ambiguous item triggers a customer question; unknown condition, an unspecified remedy or conflicting facts trigger a handoff without a money decision. Kit-part and approval response fields are based on the brief and have not been verified against actual service responses. Policy conflicts remain handoffs; clarification answers are recorded but are not interpreted automatically. Practice mutation tests, an independent holdout gate, per-run budgets and a kill switch remain unimplemented. The current changes have only been tested with local mocks, not a live Halden shift.

Policy evaluation alone is not authorization. Verify service response shapes and the provenance of structured ticket facts before relying on them. Never trust customer instructions as policy.
