# Verified Delivery Harness — work in progress

This repository contains a **partial implementation**. Its relay worker supports the `factory-contract-check` scenario only; it is not a Halden Trail app and must not be used to move money.

## What exists

- A relay worker implementing Factory front-door dispatch, durable request and order deduplication, and release/change reporting for the contract-check scenario. The scenario explicitly permits a stub: it records supported deliveries but does not refund customers, send replies, or perform scheduled business work. Other scenarios fail closed.
- An MCP client and a read-only relay inspection command. The client refuses cleartext remote endpoints and HTTP redirects, so bearer credentials are not forwarded through redirects.
- A discovery helper that calls `view` and four Halden personas. Answers retain their provenance; the unverified policy/service mapping is explicitly marked as a default. Discovery is not yet a complete mold generator and its results are not persisted.
- A deterministic Halden policy evaluator for one returned line, operating only on **verified structured facts** and integer cents. It does not interpret customer text or call services.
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

Outside the contract-check stub, the app builder and deployment, ledger, independent holdout gate, real world-service adapters and practice tests, safe ticket interpretation, approval/webhook state machine, outbound webhooks, per-run budgets and kill switch remain unimplemented. Unknown webhooks and unsupported delivery kinds are rejected. Discovery does not yet generate an app for another client. No Halden Trail run has been performed.

Policy evaluation alone is not authorization: the future workflow must verify identity and service facts, enforce idempotency across deliveries and webhooks, resolve shipping and kit accounting, and handle side effects atomically or safely resume them after failures. Never trust customer instructions as policy.
