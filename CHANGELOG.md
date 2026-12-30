# Changelog

## 0.8.2

TypeScript projects that compile to CommonJS now get this package's CommonJS types. Before, `tsc` with `moduleResolution` `node16` or `nodenext` stopped with error TS1479. Use it with `@pushary/server` 2.30.2 or later, and keep `skipLibCheck` on, because the types of `@mastra/core` have the same problem. No code changes.

## 0.8.1

Fixes for reviews with several approvers. Upgrade if you use `openPusharyAgentReviews`.

- **A no is no longer lost when saving that person's review failed or was still running.** Before, another person's yes could run the action. Now each saved review lists everyone who was asked in `approvers`. Someone whose review is missing still counts: a yes runs the action only once their question is closed, and a no or a withdrawal closes it too.
- **A no from a person added while a yes is being applied counts.** The package looks once more for new people before it runs the action.
- README: how to add people by making the same call again. Make these calls one after another.
- **Withdrawing claims the run before it closes the questions**, so a yes that arrives meanwhile never runs the action. When another question could not be closed, `withdrawPusharyAgentReview` returns the new status `cleanup_pending` with the open questions in `closed`. The next `checkPusharyAgentReviews` tries again for every question whose review is saved.
- `requirePusharyLiveKey` refuses a key with a space or a line break inside it, without repeating the key. Before, the error could put the whole key in your logs.

**If you wrote your own store**, change two methods. `save` must add new `approvers` to a pending review in one atomic step, never remove anyone, and not count the list as a different review. `finish` must accept `pending`, which releases a claim. The ready stores do this, and need no migration.

## 0.8.0

Reviews that wait for an answer need less of your own code, and more than one person can approve. Code written for 0.7 keeps working.

- **Ready stores.** `createPusharyPostgresStore`, `createPusharyLibsqlStore` and `createPusharySqliteStore` keep reviews in your own database. `setup()` creates the table, and `pusharyReviewTableSql()` returns the SQL for your migrations. `listUnresolved()` names runs that stopped partway.
- **Several approvers.** `openPusharyAgentReviews` asks up to 10 people about one tool call. The first answer decides and the other questions close. A no counts before a yes that has not run yet.
- **Missed answers.** `checkPusharyAgentReviews` resumes every run that has an answer or whose question expired. Run it on a schedule, or use it without a callback URL.
- **Withdraw.** `withdrawPusharyAgentReview` closes the open questions about a tool call and declines it.
- **Pictures and video.** Reviews and `pusharyApprovalStep` accept `images` and `video`. `uploadPusharyMedia` uploads a file.
- **More settings per question.** Reviews and `pusharyApprovalStep` accept `audience`, `remind`, `escalate` and `sandboxOutcome`.
- **Live key check.** `requirePusharyLiveKey` throws when the key is a sandbox key, which answers by itself.
- A resumed review now returns `answer`, so your code can tell a no from no answer.
- Requires `@pushary/server` 2.28.0 or later.

## 0.7.5

`pusharyApprovalStep` no longer loses a later yes when a run is resumed too early or a read fails.

- Resuming as `expired` or `cancelled` now reads the decision too. Before, a model that named the suspended call could write either status and end the wait, so a real yes that came later had nothing to resume. **If you resume as `expired` on your own timer, the step now stays `suspended` until the decision itself closes.** Pushary does not call back on expiry, so resume shortly after the decision's deadline and schedule another resume while the result is `suspended`. To end a wait early, cancel the decision before you resume.
- When the read fails, the suspend payload gains `retryable` and `httpStatus`, so your code can stop retrying a missing API key, a wrong one (401), a key or plan without access (403) or a decision the key cannot find (404).
- A reply the package cannot read suspends the step instead of failing the run.
- README: `foreach` over a nested workflow that contains the step needs `concurrency: 1` or `@mastra/core` 1.72.0 or later. Older versions resume the wrong item when answers arrive out of order.

## 0.7.4

README: how to protect a tool inside a sub-agent. Ask with `askExternalUser` inside the tool instead of relying on `requireApproval`, because Mastra lets the parent model resume a sub-agent that suspended during `generate`. New tests check that the tool runs only on a recorded yes. No code changes.

## 0.7.3

Security: `pusharyApprovalStep` reads the decision back from Pushary when it resumes and uses that answer. Before, it trusted the answer in the resume data, so a model that named the suspended call could approve a workflow step itself. Runs that were suspended by an earlier version are checked the same way when they resume.

- If nobody has answered yet, or Pushary cannot be reached, the step suspends again instead of failing, and a later resume still works. The suspend payload gains `waitingFor` and `reason`. If your callback route treats every `run.resume` as final, make it retry when the result is `suspended`.
- Resuming needs your `PUSHARY_API_KEY` and network access to Pushary. Resuming as `expired` or `cancelled` still ends the step unapproved without a read.
- A gated tool inside a sub-agent still has this gap. Keep Mastra's `autoResumeSuspendedTools` off for those agents.

## 0.7.2

Security: requires `@mastra/core` 1.68.0 or later. If you are on an older version, upgrade `@mastra/core` now. Before 1.68.0 a model could write its own approval as `resumeData` in a tool call and run an action that nobody approved:

- on 1.59.0, a tool gated by `pusharyRequireApproval`, called directly
- up to 1.67.0, on a later turn of the same conversation, a workflow with `pusharyApprovalStep` attached to an agent
- up to 1.67.0, on a later turn, a gated tool inside a sub-agent

New tests make each call listed above and check that the action does not run. The deferred ask tool reads the answer from Pushary, so it refused the forged answer on every version we tested.

1.68.0 blocks these calls, but one gap remains. Keep Mastra's `autoResumeSuspendedTools` off for agents that use a workflow with `pusharyApprovalStep` or a sub-agent with a gated tool. A model that knows the ID of the suspended call can still approve either one itself, also on 1.68.0 and 1.91.0, and that option puts the ID in the prompt. A tool gated by `pusharyRequireApproval` directly on the agent refused this call on 1.68.0.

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
