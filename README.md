# @pushary/mastra

Phone approvals for Mastra agents. Your agent asks, your user taps Approve or Deny.

Let your users approve your Mastra agent's tool calls from their phone. They tap Approve or Deny on a push titled with your product name, and the tool runs only after a yes.

Works with Mastra (`@mastra/core`) agents and workflows. For other frameworks, see [all Pushary integrations](https://github.com/Pushary).

<p align="center">
  <img src="https://pushary.com/press/readme/builder-approval-light.png" alt="An AI finance agent asks its user on their phone to approve sending $300 to a vendor, with Approve, Deny and Deny with note" width="720" />
</p>

[Try an approval in your browser, no account needed](https://pushary.com/try?utm_source=github&utm_medium=readme&utm_campaign=readme_aeo_dec3&utm_content=pushary-mastra) · [Mastra docs](https://pushary.com/docs/agents/build/mastra?utm_source=github&utm_medium=readme&utm_campaign=readme_aeo_dec3&utm_content=pushary-mastra)

## Questions this answers

- **How do I require human approval before a Mastra tool runs?** Mark the tool `requireApproval` and follow [Require approval before a tool executes](#require-approval-before-a-tool-executes). The run suspends until your user answers.
- **Do my users need a Pushary account?** No. They install the free Pushary app and open your connect link once. They never sign up or pay.
- **What happens if the user doesn't answer?** A decline, an expired question or no answer at all keeps the tool from running.
- **Can Pushary call my user if they miss the push?** Yes, with a full-access key, once you turn on calls and they opt in. Pushary phones them, reads the approval and records their spoken yes or no. See [What your customer gets](#what-your-customer-gets).
- **Can I try it before signing up?** Yes. The [browser demo](https://pushary.com/try?utm_source=github&utm_medium=readme&utm_campaign=readme_aeo_dec3&utm_content=pushary-mastra) needs no account, and the [local run](#run-without-a-model-phone-account-or-network) needs no model, phone, account or network. Real phone delivery needs a Pushary Partner plan, from $99 a month.

[Integration guide](https://pushary.com/human-in-the-loop-mastra?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=guide) · [Connect your customer’s phone](https://pushary.com/sign-up?from=agent&plan=partner&utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=partner-start) · [Report a problem](https://github.com/Pushary/pushary-mastra/issues)

## What you need

- A Pushary Partner plan, from $99 a month. [Start the trial](https://pushary.com/sign-up?from=agent&plan=partner&utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=partner-start).
- An API key from [Partner onboarding](https://pushary.com/onboarding/partner?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=partner-start), set as `PUSHARY_API_KEY`.
- Your users install the free Pushary app ([iPhone](https://apps.apple.com/us/app/pushary/id6785677563), [Android](https://play.google.com/store/apps/details?id=com.pushary.app)). They never sign up or pay.
- No phone at hand? Test with a [sandbox key](https://pushary.com/docs/agents/embed-testing?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=guide#api-sandbox) in place of the live one. Any plan or trial can make one. A simulator answers right away, with yes or the first option, and nobody gets a notification. Leave out the `connect` call: a sandbox key can't connect a customer. Signed callbacks need a live key.

## What your customer gets

1. They open your connect link once. It shows your product's name and logo and connects their phone.
2. When your agent suspends on a tool marked `requireApproval`, a push notification titled with your product name arrives, such as **Acme needs your approval**.
3. They approve or decline, pick an option or type an answer. Your server resumes the run. A decline, an expired question or no answer at all keeps the tool from running.

**Miss the push and Pushary calls them.** With a full-access key, turn on calls and confirm your brand name in your Pushary dashboard under **Calls**. A yes-or-no approval your customer leaves unanswered then rings their phone: "Hi Sam, this is Pushary calling for Acme." They answer out loud, and your code gets the answer as if they had tapped it. They opt in first: they turn calls on in the Pushary app and confirm their number on a free test call. A key bound to one customer never places a call. The call rings 2 minutes after the decision opens unless you set another delay. Outside the customer's calling hours (8 to 21 by default) it waits for the next window if the decision is still open then, and past their daily call limit it does not ring. With about 20 seconds of ringing and up to 3 minutes of talk, the decision must stay open, and your code must still take the answer, for at least 6 minutes after it opens. Use [deferred reviews](#defer-agent-reviews-without-holding-a-request-open) rather than holding a request open that long. Partner Launch, Growth and Scale include 30, 300 and 1,000 call minutes a month, metered past that up to a monthly spend cap you set. Calls start once your Partner plan is paid. [How calls work](https://github.com/Pushary/pushary-server#ring-the-end-user-when-nobody-answers)

Pushary hosts the phone delivery, the decision record and the [audit log](https://pushary.com/docs/agents/audit-log?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=readme). Mastra keeps the suspended run in its storage. Your app keeps its own sign-in, the review mapping and the action itself.

## Quick start

```bash
npm install @pushary/mastra @mastra/core zod
```

```ts
import { Agent } from '@mastra/core/agent'
import { connect, createPusharyAskTool } from '@pushary/mastra'

const config = { apiKey: process.env.PUSHARY_API_KEY! }
const { universalLink } = await connect(config, authenticatedCustomer.id)
// Once per user: show universalLink as a button or QR code.

const agent = new Agent({
  id: 'support',
  name: 'Support',
  instructions: 'Ask the customer before you refund an order.',
  model: 'openai/gpt-4o',
  tools: { askHuman: createPusharyAskTool(config, { externalId: authenticatedCustomer.id }) },
})
```

Deliver this single-use enrollment link inside your authenticated product. The customer installs the native app and enables notifications. Enrollment binds their phone to your customer ID. Customer IDs are opaque: whitespace is preserved, blank IDs are rejected, and IDs over 256 UTF-16 code units are rejected before creating a review. Real delivery requires Pushary Partner access; neither a browser simulation nor a successful provider response proves the person saw the notification.

`createPusharyAskTool` asks and waits for the answer. The model chooses when to call it, so it cannot force approval before another tool. For that, use Mastra's own `requireApproval` (below). Use yes or no for permission, a choice to pick between options, and text for missing information. On iPhone, yes or no can be answered from the lock screen. Choices and text open the app. The existing web/PWA surface remains a compatibility option.

Mastra's own approval docs: [Agent approval](https://mastra.ai/docs/agents/agent-approval).

## Run an approval locally

Use Node.js 22.13 or later:

```bash
git clone https://github.com/Pushary/pushary-mastra.git
cd pushary-mastra
npm install
npm run test:restart
```

No account, API key or model provider is needed. This example starts a real Mastra agent, exits, and resumes it in a fresh process after simulated approval, denial, choice and text answers. Refunds are simulated; it checks that a repeated answer does not execute the refund twice.

[Follow the example on your phone](examples/README.md), or clone [a complete Mastra project](https://github.com/Pushary/template-client-approvals-pushary) that opens in Mastra Studio: an agent writes a post, and it is published only after your client approves it. The adapter is MIT-licensed. Real phone delivery uses the hosted Pushary service and requires developer Partner access; your customer needs the app, not a paid plan.

## Require approval before a tool executes

Set Mastra's native `requireApproval` on the protected tool. Pass `policy: false` when a real person must answer even if a workspace policy would allow the action.

```ts
import { createTool } from '@mastra/core/tools'
import { resolvePusharyApprovals } from '@pushary/mastra'
import { z } from 'zod'

const issueRefund = createTool({
  id: 'issue-refund',
  description: 'Refund an order',
  inputSchema: z.object({ orderId: z.string(), amount: z.number().positive() }),
  outputSchema: z.object({ refunded: z.boolean() }),
  requireApproval: true,
  execute: async (input) => refundOrderIdempotently(input),
})

const output = await agent.generate('Refund this order', {
  memory: { thread: customerConversation.id, resource: authenticatedCustomer.id },
})
if (output.finishReason === 'suspended') {
  const { runs } = await agent.listSuspendedRuns({ resourceId: authenticatedCustomer.id })
  const outcome = await resolvePusharyApprovals(
    { ...config, externalId: authenticatedCustomer.id, policy: false, maxApprovals: 5 },
    { agent, runs: runs.filter((run) => run.runId === output.runId) },
  )
  for (const review of outcome.resolved) {
    if (review.output) await saveAgentOutput(review.runId, review.output)
    if (review.reviewError || review.resumeError || review.discoveryError) await flagForRecovery(review)
  }
  await handlePendingRuns(outcome.pending)
}
```

Register `issueRefund` in the agent's tools and configure its storage. The example's business functions belong to your application.

The resolver forwards native tool arguments as structured input. Its optional `subject(pending)` supplies trusted parameters, presentation, action target, actor, environment, and context. Resolve customer identity from authenticated application ownership; never from model-supplied tool arguments. Supply trusted `runs`, `threadId`, or `resourceId`; unfiltered global resolution is rejected.

Each resumed generation is returned as `resolved[].output`. A customer-routing, question-preparation, missing-call-identity, or gate failure is returned as `reviewError` with that run still pending; its resume was not attempted. `resumeError` means the native resume was attempted and failed. Either outcome preserves earlier generations in the same batch. Subsequent suspensions are rediscovered; the resolver stops at `maxApprovals` (default 10), a data question, or an error and returns pending work. `allApproved` requires no pending work or recovery errors. It does not mean an arbitrary business side effect succeeded.

Without `policy: false`, the shared gate can resolve via policy. This blocking helper denies unanswered calls when its local wait ends. Use deferred reviews when the customer may answer after the request finishes.

## Protect a tool inside a sub-agent

Ask inside the tool when it runs in a sub-agent. Mastra's own `requireApproval` is not enough there: when a sub-agent suspends during `generate`, Mastra lets the parent model resume it, so a model that names the suspended call can approve the tool itself. We reproduced this on `@mastra/core` 1.68.0 and 1.91.0. Leave `requireApproval` off for that tool and check the answer before the action:

```ts
import { askExternalUser } from '@pushary/mastra'

const issueRefund = createTool({
  id: 'issue-refund',
  description: 'Refund an order',
  inputSchema: z.object({ orderId: z.string(), amount: z.number().positive() }),
  execute: async ({ orderId, amount }) => {
    const answer = await askExternalUser(config, {
      question: `Refund ${amount} for order ${orderId}?`,
      type: 'confirm',
      externalId: authenticatedCustomer.id,
      node: 'issue-refund',
      expiresInSeconds: 60,
    })
    if (!answer.approved) return { refunded: false, status: answer.status }
    return refundOrderIdempotently({ orderId, amount })
  },
})
```

The call waits up to 55 seconds, or your `timeoutMs`, and no answer means no refund. Every call asks again, so an earlier yes is never reused. `expiresInSeconds: 60` closes the question soon after the wait ends, because a later yes would not refund anything. If people need longer to answer, move the action out of the sub-agent and use `pusharyApprovalStep` in a workflow.

Take the customer's ID from your authenticated request, never from the model.

If you keep `requireApproval` on a sub-agent tool, keep Mastra's `autoResumeSuspendedTools` off, because that option puts the ID of the suspended call in the prompt. This lowers the risk but does not remove it.

## Defer agent reviews without holding a request open

The agent remains a Mastra agent. Mastra persists its suspended execution; Pushary stores and delivers the question. Your database keeps the small mapping between them, in [a store this package provides](#store-the-reviews-in-your-database), and your application controls who may resume it.

For protected actions, keep `requireApproval: true`. For questions, install the deferred ask tool:

```ts
import { createPusharyDeferredAskTool, openPusharyAgentReview } from '@pushary/mastra'

const askHuman = createPusharyDeferredAskTool(config, { externalId: authenticatedCustomer.id })

const output = await agent.generate('Prepare this order', {
  memory: { thread: customerConversation.id, resource: authenticatedCustomer.id },
})
if (output.finishReason === 'suspended') {
  const { runs } = await agent.listSuspendedRuns({ resourceId: authenticatedCustomer.id })
  const run = runs.find((item) => item.runId === output.runId)
  if (run) {
    for (const call of run.toolCalls) {
      await openPusharyAgentReview(config, {
        agent,
        agentId: 'order-agent',
        runId: run.runId,
        toolCallId: call.toolCallId!,
        externalId: authenticatedCustomer.id,
        actionVersion: order.draftVersion,
        store: reviewStore,
        callbackUrl: `${publicUrl}/pushary/callback`,
        expiresInSeconds: 3600,
        requireReachable: true,
      })
    }
  }
}
```

Register `askHuman` on the agent alongside its protected tools. Only pass approvals or suspensions from this package's deferred ask tool to `openPusharyAgentReview`; other tools may define different resume protocols. Disable conversational automatic tool resumption for customer-review flows and keep Mastra's resume APIs on your trusted server.

Opening a review happens after native suspension, so the snapshot exists before the notification is sent. The saved binding includes agent, run, tool call, customer, question, exact input fingerprint, trusted subject fingerprint, and business action version. Reopening the same review is idempotent; changing the recipient, question, arguments, subject, or version creates a different identity. Context stores fingerprints instead of duplicating the question and is validated against the API's 2,000-character limit before creation. Keep `actionVersion` stable for the same validated draft and change it whenever that business action changes. A tool-call ID identifies one invocation, not every future invocation of that tool.

### Receive and reconcile an answer

`callbackUrl` is optional for agent reviews. A polling worker can store the decision ID and call `resumePusharyAgentReview` later, without deploying a public callback endpoint. A `pending` result leaves the run suspended. Use the signed callback path below when you need immediate wake-up, with reconciliation as a fallback.

Verify the raw callback first. The callback's answer is not used as authority: the resume helper reads the current decision through the authenticated SDK, validates its saved binding and the returned question/options, and checks the native suspended call again. The API's cache may omit the recipient (`externalId: null`); that is accepted only when the authoritative context exactly matches the saved binding. A returned recipient must match. Mastra does not expose a run ID inside the question tool's execution context, so the resume helper performs the run-level check; do not bypass it with a direct tool resume call.

```ts
import { resolveTimestampedPusharyCallback, resumePusharyAgentReview } from '@pushary/mastra'

export async function POST(request: Request) {
  const raw = await request.text()
  const callback = resolveTimestampedPusharyCallback(raw, request.headers.get('pushary-signature'), webhookSecret)
  if (!callback) return new Response('Invalid signature', { status: 401 })

  const saved = await reviewStore.get(callback.correlationId)
  if (!saved) return new Response('Review mapping not ready', { status: 503 })

  const result = await resumePusharyAgentReview(config, {
    agent: getAgent(saved.agentId),
    agentId: saved.agentId,
    externalId: saved.externalId,
    decisionId: saved.decisionId,
    store: reviewStore,
    currentActionVersion: (review) => readCurrentDraftVersion(review),
  })
  await recordResumeOutcome(result)
  if (['unknown', 'busy', 'pending'].includes(result.status)) return new Response('Retry later', { status: 503 })
  return new Response('Recorded', { status: 200 })
}
```

For long generations, durably enqueue the verified callback and run this work in your worker. Persist callback receipt before acknowledging it. Retry `unknown` after the create-to-save window and `busy` after another resume finishes. Reconcile pending review records against the SDK periodically because webhook delivery has bounded retries. `resumePusharyAgentReview` also works from that reconciliation job without a callback.

A resumed result returns the full generation and any newly suspended run. Handle both, then create reviews for the new calls as needed. A discovery error is returned alongside the generated output so it can be retried without rerunning the action. Confirm `yes` permits an approval; `no`, expiry, or cancellation declines it. Select and input resume the question tool with the original value and `approved: false`, including when the text is literally `yes`.

### Store the reviews in your database

The package comes with a store for Postgres, libSQL (Turso) and SQLite. It needs one small table, and no transactions, so a connection pooler is fine.

```ts
import { Pool } from 'pg'
import { createPusharyPostgresStore } from '@pushary/mastra'

const reviewStore = createPusharyPostgresStore(new Pool({ connectionString: process.env.DATABASE_URL }))
await reviewStore.setup()
```

Use `createPusharyLibsqlStore(client)` with `@libsql/client`, and `createPusharySqliteStore(database)` with `better-sqlite3` or `node:sqlite`. SQLite is for processes on one machine that share the file.

Run `setup()` when you deploy or when the server starts, not inside a customer's request. It creates the table if it is missing. If you manage your own migrations, `pusharyReviewTableSql()` returns the same SQL. The table is called `pushary_reviews`; pass `{ tableName }` to change that.

At most one worker resumes a run at a time, also when several workers read the same answer. The database enforces it.

If you write your own store, implement `PusharyCompleteReviewStore`:

| Operation | Required behavior |
|---|---|
| `save(review)` | Insert the immutable binding idempotently; refuse conflicting identity and never reset existing state. `approvers` is not part of the identity. When a pending review is saved again, add the new people to the saved list in one atomic step, and never remove anyone, also when the new review has no list. |
| `get(decisionId)` | Read durable state. Validate serialized records with `pusharyAgentReviewSchema`. |
| `claim(decisionId, runId)` | Atomically move pending to resuming. Only one worker may claim a decision; serialize all resumes for the same run. Return `busy` if that run has a resuming or uncertain record, otherwise `settled` for an already terminal decision. |
| `finish(decisionId, state, reason?)` | Set completed, stale, or uncertain from the claimed state. Accept pending to release the claim, which happens when a withdrawal could not close its question, or when someone else was asked while a yes was applied. Persist diagnostic reasons. |
| `supersede(decisionId, reason)` | Move a pending review to stale in one step, without claiming the run. Do nothing in any other state, or when the review does not exist. |
| `listForCall(runId, toolCallId)` | Every review of one tool call, in any state. |
| `listPending({ after?, limit })` | Pending reviews in the order of their decision ID, starting after `after`. |

A store written for 0.7 has the first four operations. It still works for one approver. Several approvers and the missed-answer check need all seven. [The SQLite example](examples/review-store.mjs) shows the first four written by hand.

### Ask several people

```ts
import { openPusharyAgentReviews } from '@pushary/mastra'

const { reviews, notAsked } = await openPusharyAgentReviews(config, {
  agent,
  agentId: 'order-agent',
  runId: run.runId,
  toolCallId: call.toolCallId!,
  externalIds: ['client-7', 'manager-2'],
  actionVersion: order.draftVersion,
  store: reviewStore,
})
```

The first answer your server reads decides, yes or no, and the other questions close. A no always comes before a yes that has not run yet: when both are there, the action does not run, and the outcome names the person who said no. To make sure of that, a yes runs the action only after every other question is closed. If one cannot be closed, `resumePusharyAgentReview` throws and nothing is claimed, so you can apply the same answer later. If one person's question expires, the others can still answer. The run is declined for lack of an answer only when nobody is left who could give one. The call throws when nobody could be asked. You can name up to 10 people.

`notAsked` names the people who could not be asked, with the error. Make the same call again for them. Nobody gets a second question: when Pushary has the question already and only saving it in your store failed, the call picks up that question. You can also add people when you repeat the call. Make these calls one after another, not at the same time from two places: until a call has returned, a no from someone it is asking may not be saved yet, so another person's yes can still run the action. If that call throws, repeat it before you apply another answer. Each saved review lists everyone who was asked in `approvers`, so keep this field in your own store. That way a question whose save failed still counts: a no or a withdrawal closes it, and a yes runs the action only once it is closed. While another review of the call is waiting, the next answer or check for missed answers saves it again, and the check after that applies its answer.

Run the check for missed answers below as well. When a yes could not be applied at once, for example because another question could not be closed, the next check applies it.

Resume each review the same way as for one person. The outcome says who else had a question open in `closed`, and `answer.status` tells a real no (`answered`) from no answer at all (`expired` or `cancelled`).

### Check for missed answers

Pushary calls back only when a person answers, and a callback can be lost. Run this on a schedule, or use it alone, without a callback URL:

```ts
import { checkPusharyAgentReviews } from '@pushary/mastra'

const { checked, next } = await checkPusharyAgentReviews(config, {
  store: reviewStore,
  agentFor: (review) => getAgent(review.agentId),
  currentActionVersion: (review) => readCurrentDraftVersion(review),
})
for (const { review, outcome } of checked) await recordResumeOutcome(review, outcome)
```

It resumes the runs that have an answer and declines the ones whose question expired. One failure does not stop the rest; it comes back as `failed` with its error. It reads up to 100 reviews. When there may be more, pass `next` as `after` in the following run.

### Take a request back

```ts
import { withdrawPusharyAgentReview } from '@pushary/mastra'

await withdrawPusharyAgentReview(config, { ...review, agent, store: reviewStore })
```

Withdrawal claims the run before closing questions and declining the call in Mastra. If a sibling question cannot be closed, `cleanup_pending` means the call was declined and `closed` identifies outstanding cleanup. Run `checkPusharyAgentReviews` to retry it. A yes that arrives while you withdraw does not run the action. `duplicate` means an answer already decided the call, `stale` that Mastra no longer waits for it, and `busy` that an answer is being applied right now. If the initiating question cannot be closed, the function throws and nothing changes, so you can try again. For a question from `createPusharyDeferredAskTool`, the tool returns `cancelled` and never the answer.

### Show a picture or a video

```ts
import { uploadPusharyMedia } from '@pushary/mastra'

const image = await uploadPusharyMedia(config, file, 'The post as it will appear')
await openPusharyAgentReview(config, { ...target, images: [image] })
```

A question can show up to two pictures and one video. Keep the returned reference with your draft. A second upload counts as a different picture, so it opens a new question.

Reviews also accept `audience`, `remind` and `escalate`. They work the same as in [`@pushary/server`](https://github.com/Pushary/pushary-server).

### Refuse a sandbox key in production

A sandbox key answers every question by itself, with yes unless you choose otherwise. Call this once when your server starts, so a wrong key cannot approve anything:

```ts
import { requirePusharyLiveKey } from '@pushary/mastra'

await requirePusharyLiveKey(config)
```

### Recover a run that stopped partway

A stale review never resumes. Regenerate the business action and request review for its new version. A resume exception is uncertain: it may have executed before the response was lost. The helper records uncertainty and never automatically retries that decision. If persisting that outcome also fails, it returns `persistenceError` alongside any generated output and leaves the original claim for recovery. A process crash while resuming similarly leaves a visible claimed record. `reviewStore.listUnresolved()` returns these records with their reason; a recent one can still be in progress. Alert on them, inspect the Mastra snapshot and the business system's execution receipt, then mark the record completed if execution is confirmed. Otherwise stop/cancel the obsolete run and reconcile the business action before creating a replacement. While a run is uncertain, every other review of that run returns `busy`. Do not reset a claim just because a timeout elapsed. Preserve the original binding and recovery reason.

An application version check before resumption cannot prevent a concurrent edit by itself. Validate that same business revision inside the protected tool, preferably with the database write's conditional update. Business side effects still need their own idempotency keys or reconciliation; this adapter does not promise exactly-once external execution.

## Short questions and workflows

`createPusharyAskTool(config, { externalId })` is the blocking form of confirm/select/input. It returns `{ approved, value, status }`. A model-selectable question tool alone cannot enforce approval before another tool.

`pusharyApprovalStep` retains the existing workflow integration and now accepts all three types:

```ts
import { pusharyApprovalStep, pusharyApprovalStepInputSchema, pusharyAnswerSchema } from '@pushary/mastra'
import { createWorkflow } from '@mastra/core/workflows'

const review = pusharyApprovalStep(config, { callbackUrl, externalId: authenticatedCustomer.id })
const workflow = createWorkflow({
  id: 'customer-review',
  inputSchema: pusharyApprovalStepInputSchema,
  outputSchema: pusharyAnswerSchema,
}).then(review).commit()
```

If the agent was stopped, the step finishes without suspending and returns `status: 'stopped'` with `approved: false`. `openPusharyAgentReview` throws and saves no review. A `switch` over `PusharyAnswer['status']` needs a `stopped` case.

Input includes `operationId`, `question`, `type`, optional select `options`, and an external ID unless configured on the step. Each operation ID must identify one business action/revision, including each foreach item. Resume its correlation label with `{ answer, status: 'answered' }`, or `{ answer: null, status: 'expired' }`. The legacy `{ answer }` form defaults to answered. Output adds `status` and permits a null value for expiration/cancellation. A later workflow step must explicitly check `approved` before a protected action; branching on a truthy text answer is not approval. Only your authenticated callback/reconciliation handler should supply resume data after validating the saved operation binding.

On resume the step reads the decision back from Pushary and uses that result, not the one in the resume data. This includes a resume as `expired` or `cancelled`: the step ends unapproved only when Pushary recorded that. To end a wait early, cancel the decision in Pushary first, then resume.

If nobody has answered yet, or the read fails, the step suspends again: `run.resume` returns `suspended`, and the step's suspend payload says why in `waitingFor` (`answer` or `pushary`) and `reason`. Resume it again later with the same label, and do not acknowledge the callback until the run has moved on.

Pushary calls back only when someone answers, not when a decision expires or is cancelled. If a run must end without an answer, resume it as `expired` on your own timer shortly after the decision's deadline, and schedule another resume while the result is `suspended`. `expiresInSeconds` accepts 60 seconds to 24 hours, and a workspace rule can replace it, so do not rely on a single resume at the exact deadline.

When `waitingFor` is `pushary`, check `retryable` before you schedule another resume. `false` means the same request will keep failing, for example a missing API key, a wrong one (`httpStatus` 401), a key or plan without access (403) or a decision this key cannot find (404). Fix the cause and resume, or end the run with `run.cancel()`. Limit your retries when it is `true` too.

If you run `foreach` over a nested workflow that contains this step, use `concurrency: 1` or `@mastra/core` 1.72.0 or later. Older versions resume the wrong item when answers arrive out of order, and the run fails. A `foreach` directly over the step works on every supported version.

## Runtime requirements

This version requires `@pushary/server ^2.28.0`, Mastra `>=1.68.0 <2.0.0`, and Node.js 22.13 or later, matching Mastra's runtime requirement. Before Mastra 1.68.0 a model can write its own approval and run a gated action that nobody approved, without knowing the ID of the suspended call, so older versions are not supported. Configure Mastra with persistent storage for delayed answers.

A tool with `requireApproval` directly on the agent refused a model that named the suspended call on 1.68.0, and `pusharyApprovalStep` refuses it from 0.7.3. A tool inside a sub-agent needs [its own check](#protect-a-tool-inside-a-sub-agent).

## Run without a model, phone, account, or network

```bash
npm install
npm test
npm run typecheck
npm run test:restart
```

The [restart example](examples/durable-agent.mjs) uses real Mastra agents, the real SQLite storage provider, an application review table, and a scripted model. It starts a review in one process and resumes it in a fresh process for approval, denial, selection, and text. It checks that denial never runs the simulated refund, a repeated answer never resumes it twice, and select/input preserve `yes` as data. It leaves SQLite evidence in a temporary directory. HTTP responses are simulated; this does not exercise native notification delivery.

Unit tests cover tenant/context mismatch, early callbacks, concurrent claims, stale inputs/versions, expiration, uncertainty, and subsequent suspensions. A real parallel workflow test covers all three question types. Real mobile enrollment and physical-device notification handling require a separate integration check.

## Exercise the real phone path

Run these commands from this package's source checkout after `npm install` and `npm run build`. Supply a **Partner** API key through your local secret environment as `PUSHARY_API_KEY` and the enrolled customer's exact ID as `PUSHARY_EXTERNAL_ID`. The key must belong to a workspace with Partner access; Partner onboarding issues a full-access key. Set `PUSHARY_BASE_URL` only when using a different API environment, including its `/api/v1/server` path.

If the test customer has not enrolled, run this once and open the printed private enrollment link on their phone:

```bash
node examples/durable-agent.mjs --live connect
```

Start a review, answer it in the native app, and continue the saved agent in a separate process:

```bash
node examples/durable-agent.mjs --live start /tmp/pushary-phone-check approve
node examples/durable-agent.mjs --live answer /tmp/pushary-phone-check approve
```

The live mode uses real Pushary HTTP requests and requires a reachable recipient. It still uses a scripted model and a local simulated refund, so no model key is needed and no money moves. There is no public callback server to configure. `answer` checks once and prints `pending` if the person has not answered; run it again after answering, or invoke it from your existing job scheduler. Decisions expire after one hour. Stop and restart the runner or phone app while pending to exercise recovery.

Repeat with `deny`, `select`, and `input` in place of `approve`. Each scenario gets separate SQLite files in the given directory. Confirm `yes` is permission; selections and text remain data. The runner verifies the returned values, checks simulated execution counts, saves the generated output, and checks that another resume returns `duplicate`. Repeating `start` while pending reuses the saved run and review. A completed, stale, busy, or uncertain action is never silently restarted. Use a new directory for a new business action, and keep these local databases private. Switching customer, API environment, or credential for an existing directory is rejected; restore the original configuration to finish that action. The database stores only a credential fingerprint, never the key. If a process dies after Mastra finishes but before the example saves its output, a duplicate with missing output exits with an error for manual recovery; it never executes the action again.

The automated transport check drives this same live CLI through a local HTTP server, with separate processes for start and answer:

```bash
npm run test:live-http
```

That check covers pending answers, start retries, approval, denial, selection, text, duplicate resumption, and customer isolation. It is not evidence of physical notification delivery. Record a real phone run before making that claim. OS notification delivery and in-app behavior also require the native/server review changes to be available in your test environment.

## Links

- [Human in the loop for Mastra](https://pushary.com/human-in-the-loop-mastra?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=readme): what your customer sees, with the full example.
- [Mastra guide](https://pushary.com/docs/agents/build/mastra?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=readme) in the Pushary docs.
- [Partner plan](https://pushary.com/partners?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=readme), from $99 a month. All plans are on the [pricing page](https://pushary.com/pricing?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=readme).
- [Browser demo](https://pushary.com/try?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-mastra&utm_content=readme) of one approval.
- Other adapters: [Vercel AI SDK](https://github.com/Pushary/pushary-ai-sdk), [LangGraph](https://github.com/Pushary/pushary-langgraph), [durable workflows](https://github.com/Pushary/pushary-durable).

MIT
