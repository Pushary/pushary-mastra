# Changelog

## 0.7.1

README: if your customer misses the push, Pushary can call them and take a spoken yes or no, with the call minutes each Partner tier includes. The package description says so too. No code changes.

## 0.7.0

`fallback` option: also ask a backup person (one end user or a team role or member) if the end user has not answered after `afterSeconds`. Whoever answers first decides. Off unless set; a rule's fallback still applies without it. Requires @pushary/server 2.19.0.

## 0.6.1

Callbacks are verified once. `resolveTimestampedPusharyCallback` now comes from `@pushary/server/adapters` instead of a copy here, and it parses the body after the `Pushary-Signature` check instead of checking the signature a second time, so a callback signed close to the 300 second limit is no longer refused. Same name, same result. Requires `@pushary/server` 2.12.

## 0.6.0

Callbacks can be verified with replay protection. `resolveTimestampedPusharyCallback(rawBody, signature, secret)` reads the `Pushary-Signature` header (`TIMESTAMPED_SIGNATURE_HEADER`) and refuses a body-only signature or a timestamp more than 300 seconds from now, so a captured callback cannot be replayed. `verifyTimestampedWebhookSignature` and `TIMESTAMPED_SIGNATURE_HEADER` are re-exported. `resolvePusharyCallback` is unchanged: switch your callback route to the new function and header. Requires `@pushary/server` 2.10.

## 0.5.0

An agent stopped in Pushary is told it was stopped. Nothing is approved. `stopped` is a new status: an exhaustive switch on it needs one more case.

## 0.4.2

README: what you get after you sign in, plans, and links to the integration's pages. No code changes.

## 0.4.1

The README and the package description now lead with what the package does: your agent asks, your user taps Approve or Deny on their phone. No code changes.

## 0.4.0

**Customer approvals and questions for Mastra agents.**

Require approval before protected tools execute, or suspend a confirm, choice or text question until the customer answers. The native Pushary app is the primary review surface.

Persist Mastra runs and the application review mapping to resume after a process restart. Bind the customer and exact draft version, preserve returned output, and refuse duplicate or mismatched resumes.

Requires the shared Pushary SDK 2.1. Finish existing pending operations on their original SDK version before upgrading. The adapter is MIT-licensed; real phone delivery uses the hosted Partner service.

[Run or adapt the example](https://github.com/Pushary/pushary-mastra/blob/main/examples/README.md).
