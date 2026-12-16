## Summary

**In one sentence**: A switch in the settings keeps a draft on the device it was written on.
**Background**: Today a draft shows up on every device you are signed in on.
**Why**: Someone wrote half a message at work and their family saw it on the home tablet.
**Options considered**

| | Option | Pros | Cons |
| --- | --- | --- | --- |
| **A (chosen)** | A switch, off by default | Nobody loses today's behaviour | One more setting |
| B | Never share drafts | Simple | People who want them shared lose that |

**Who decided**: The owner, in the discussion on the request.
**If it goes wrong**: At worst drafts stop showing up on the other devices; reverting the pull requests brings back today's behaviour.
**How to verify**: Sign in on two devices and write a draft on one; it shows up on the other only with the switch on.

## Requirement

People want to keep a draft on the device they wrote it on ("I do not want my family to read my half-written messages").

## Acceptance criteria

1. The account stores the switch, off by default (test `stores_draft_switch`).
2. With the switch off, a draft is not sent to other devices (test `keeps_draft_local`).

## Decisions

1. The switch is off by default (source: the owner's comment on the request).

## Open questions

1. Should the switch be on for people who already share drafts?

## Out of scope

1. The mobile app.

## Current state

1. Every draft is sent to every device (`src/sync/drafts.js:40`, `pushDraft`).

## PR split

| # | What | Where | Depends on | How to verify |
| --- | --- | --- | --- | --- |
| 1 | Server: store the switch | `src/server/account.js` | none | test stores_draft_switch; criterion 1 |
| 2 | Sync: keep a draft local while the switch is off | `src/sync/drafts.js` | 1 | test keeps_draft_local; criterion 2 |

## Risks

none
