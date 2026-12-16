# Verified Delivery Harness — work in progress

This repository contains a **partial implementation**. Halden delivery and release paths have only been tested against local mocks; they are not verified for a live shift.

## What exists

- A relay worker implementing Factory front-door dispatch, durable request and order deduplication, and release/change reporting. The contract-check scenario uses a stub.
- An MCP client and a read-only relay inspection command. The client refuses cleartext remote endpoints and HTTP redirects, so bearer credentials are not forwarded through redirects.
- Halden discovery validates the world tool inventory, asks the four personas about policy and unresolved precedence, and reads the practice returns policy. The answers, tool schemas, and unresolved defaults are persisted in the local database. Discovery alone does not authorize deployment.
- A Halden adapter for single-line returns, an approval journal, and a webhook dispatcher with locally mocked tests. Money calls use stable idempotency keys and check remaining line balances.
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

To inspect the relay without consuming messages:

```sh
SIM_HOURS_URL=https://simhours.10academy.org npm run relay:inspect
npm run relay:inspect
```

The inspection command only initializes the relay MCP connection and lists tools; it does not poll, acknowledge, or respond to messages. The included relay URL is the host provided for this project, not an automatic trust decision for other deployments.

## Important policy ambiguity

The holiday example offers $167.20 credit on a $160 item, while R6 says a credit cannot exceed the remaining amount paid. The evaluator preserves the stated **offer**, but returns `requires_clarification` instead of authorizing a credit above the cap. A gift recipient's credit-only rule also conflicts with the replacement-first and shipping-refund rules in some cases; those likewise require clarification. Confirm precedence with the client before executing these cases.

## Still required before a live run

The Halden adapter assumes `helpdesk_get_ticket` returns a `ticket.return_details` object with boolean policy facts. This shape has **not** been verified against the actual service; unstructured tickets are handed to a person instead of being interpreted. Kits, shipping refunds, and unavailable replacements are also handed off. These limitations mean a Halden run may not meet the scenario's targets. The evaluator preserves unresolved policy conflicts as handoffs; it does not interpret clarification answers automatically. The approval journal likewise assumes response fields that still need verification. Practice mutation tests, an independent holdout gate, per-run budgets and a kill switch remain unimplemented. No live Halden shift has been tested.

Policy evaluation alone is not authorization. Verify service response shapes and the provenance of structured ticket facts before relying on them. Never trust customer instructions as policy.
