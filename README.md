# Verified Delivery Harness — work in progress

This repository contains a **partial implementation**, not a deployable Factory contract v1 harness. Do not start a scored run with it or use it to move money.

## What exists

- An MCP client and a read-only relay inspection command. The client refuses cleartext remote endpoints and HTTP redirects, so bearer credentials are not forwarded through redirects.
- A discovery helper that calls `view` and four Halden personas. Answers retain their provenance; the unverified policy/service mapping is explicitly marked as a default. Discovery is not yet a complete mold generator and its results are not persisted.
- A deterministic Halden policy evaluator for one returned line, operating only on **verified structured facts** and integer cents. It does not interpret customer text or call services.
- Tests for the worked examples and policy boundaries.

## Try it

Node.js 22.9 or later is required. Set `SIM_HOURS_URL` and `SIM_HOURS_RELAY_KEY` in your environment or a local `.env` (see [.env.example](.env.example)). Never commit secrets.

```sh
npm test
npm run relay:inspect
```

The inspection command only initializes the relay MCP connection and lists tools; it does not poll, acknowledge, or respond to messages. The included relay URL is the host provided for this project, not an automatic trust decision for other deployments.

## Important policy ambiguity

The holiday example offers $167.20 credit on a $160 item, while R6 says a credit cannot exceed the remaining amount paid. The evaluator preserves the stated **offer**, but returns `requires_clarification` instead of authorizing a credit above the cap. A gift recipient's credit-only rule also conflicts with the replacement-first and shipping-refund rules in some cases; those likewise require clarification. Confirm precedence with the client before executing these cases.

## Still required before a live run

The front-door server/relay worker, durable order and request deduplication, async run orchestration and ledger, deployment, independent holdout gate, real world-service adapters and practice tests, safe ticket interpretation, approval/webhook state machine, outbound webhooks, version routing, retries, per-run budgets and kill switch, and change reporting are not implemented. Discovery does not yet validate the actual service schemas or generate an app for another client. No scored run or contract check has been performed.

Policy evaluation alone is not authorization: the future workflow must verify identity and service facts, enforce idempotency across deliveries and webhooks, resolve shipping and kit accounting, and handle side effects atomically or safely resume them after failures. Never trust customer instructions as policy.
