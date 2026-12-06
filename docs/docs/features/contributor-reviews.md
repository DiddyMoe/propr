---
sidebar_label: "Contributor Reviews"
title: "Review your own pull requests on upstream repositories"
description: "Have ProPR review a pull request you opened on a public repository you do not maintain, and publish the review there as you."
---

# Contributor Reviews

Contributor reviews are for open-source work on repositories where the ProPR GitHub App is not installed. ProPR reviews a pull request you opened on an allowlisted public repository and publishes the result there under your own GitHub account. You can ask through MCP or by commenting `/propr review` on the pull request.

The feature is off until you turn it on. It is available to instance administrators, and each administrator connects their own token and keeps their own repository list and request history.

What ProPR posts is one of two things:

- **Inline review.** One GitHub review with the `COMMENT` event and inline comments on the changed lines where a finding points at the diff. ProPR never approves or requests changes.
- **Summary comment.** One conversation comment on the pull request.

The reviewer is a model you enable in ProPR. It reads only what ProPR hands it: the pull request title, description, file list, and diff, plus the full text of selected changed files at the reviewed commit. It gets no checkout of the repository and no GitHub credential. ProPR fetches the pull request, then publishes the result itself in a separate step.

## Set it up

Open **Settings → Contributor reviews**.

1. **Connect a token.** Create a classic personal access token (it starts with `ghp_`) with the `public_repo` scope, on the same GitHub account you sign in to ProPR with. Paste it into the protected field. ProPR checks the token with GitHub, encrypts it, and stores it. The token is never shown again or written to logs. Settings warns you if the token carries scopes beyond `public_repo`. Fine-grained tokens are refused, because GitHub does not let them contribute to public repositories where you are not a member.
2. **Turn on _Accept contributor review requests_.**
3. **Choose a default reviewer and format.** The reviewer list shows enabled Claude Code, Codex, and Antigravity models. Those are the agents ProPR can confine to the supplied pull request; other agent types and synthetic pools cannot run contributor reviews. A request with no model uses the default. Without a default, every request must name a model.
4. **Add repositories.** Enter `owner/name` or a GitHub URL. ProPR checks through your token that the repository exists and is public. Private repositories are refused.
5. **Turn on _Watch for `/propr review`_** for each repository where you want to use the comment command. MCP requests work without the watch.

The section also shows the publishing account, the token's health, and each repository's last completed scan, latest scan error, and recently refused commands.

Contributor reviews run only when the reviewer's agent uses the built-in Docker runtime. On the Sprites or Fly Machines runtimes, the request fails rather than running the reviewer without its limits.

## Ask through MCP

The contributor review tools need the `contribute` scope. An MCP connection made before this feature existed does not have it, so reconnect the client and grant the scope. See [MCP Server](./mcp.md).

| Tool | Purpose |
| --- | --- |
| `review_external_pull_request` | Start a review. Takes `repository`, `pullRequest`, `expectedHead` (the full 40-character head SHA you pushed), `publish`, and `idempotencyKey`, plus optional `model`, `format` (`inline` or `summary`), and `instruction` (focus notes, up to 2,000 characters). |
| `get_contributor_review` | Read one request: state, reviewer, frozen head, error, coverage, publication URL, and the stored findings once the analysis is done. |
| `list_contributor_reviews` | List your requests, newest first, optionally filtered by state. |
| `cancel_contributor_review` | Cancel a request before publishing starts. |
| `retry_contributor_review` | Retry a failed, interrupted, or uncertain request. |

`publish: false` stores the analysis without posting anything, so you can preview the result before you publish it. Reusing an `idempotencyKey` with the same arguments returns the original request; reusing it with different arguments returns `IDEMPOTENCY_CONFLICT`.

The model you name is resolved exactly. An unknown, disabled, or unconfinable model is refused before anything runs; ProPR never substitutes a different model.

## Ask with a comment

On a pull request you opened in a watched repository, post a comment whose first non-blank line is:

```text
/propr review [model=<model>] [format=inline|summary]
```

Any lines after the command are focus notes for the reviewer. They cannot change who may run a review or how the reviewer runs.

```text
/propr review model=claude-opus-4-5 format=summary
Focus on error handling in the retry path.
```

ProPR acts on the comment only when all of these hold:

- You wrote the comment, and nobody else edited it.
- The command opens the first non-blank line at column one. Quoted or fenced lines never count.
- The comment was posted after you turned the watch on for that repository.
- The pull request is open, you opened it, and it targets the watched repository.

Polling picks up the command, not a webhook. ProPR scans each watched repository about once a minute while the daemon runs. `CONTRIBUTOR_REVIEW_POLL_INTERVAL_SECONDS` changes the interval (minimum 15 seconds), and GitHub's rate-limit headers can lengthen it. While the stack is idle or stopped, the scan pauses; on resume, it reads comments posted in the meantime. A comment that was posted and then deleted between two scans is never seen.

ProPR posts nothing in reply to a command. An accepted command shows up under **Requests** in Settings with a link back to the comment. A refused command, such as one with an unknown option, an unknown model, or someone else's pull request, is listed under its repository in Settings with the reason.

A comment request reviews the pull request head at the time ProPR reads the command.

## Request states

| State | Meaning |
| --- | --- |
| Queued | Accepted and waiting for a worker. |
| Reviewing | The reviewer is analyzing the pull request. |
| Ready to publish | The analysis is stored and waiting to publish. |
| Publishing | ProPR is posting to GitHub. |
| Published | The review or comment is on GitHub. **Open on GitHub** links to it. |
| Preview ready | The analysis is stored and nothing was posted (`publish: false`). |
| Stale | The pull request changed before publishing: a new head commit, a new base branch, or it closed. Request a new review. |
| Interrupted | A restart stopped the work partway. Retry it. |
| Failed | The request stopped with the error shown. Retry it after fixing the cause. |
| Publication uncertain | GitHub's response to the publish call was lost. Retry it; ProPR first looks for a review it may already have posted, so a retry does not post twice. |
| Cancelled | You cancelled it. |

Before running the model and again before publishing, ProPR rechecks the request. It confirms that the feature is still on, the repository is still public and on your list, your token is still valid and still belongs to you, and the pull request is still open with the same head and base. Before the model runs, it also confirms that the reviewer is still enabled. A request that fails a recheck becomes failed or stale instead of posting a review of code that has changed.

Retrying a request whose analysis is stored only publishes; it does not rerun the model. Cancelling a request whose model is already running lets that run finish and discards its result.

Turning the feature off, removing a repository, or disconnecting the token makes pending requests fail at their next check. A request that has already started publishing is not interrupted.

## Reading the result

Expand **Result** on a request in Settings to see the overall evaluation and the numbered findings, each with its smallest correction and, when the reviewer gave one, its file and line. `get_contributor_review` returns the whole stored analysis, including suggestions and the full reviewer output. All of it is model text, labeled as untrusted. Treat it as a draft opinion, not a verdict.

The published review says that ProPR generated it at the author's request and names the reviewer model and the reviewed commit. Before posting, ProPR defuses `@mentions`, issue references, HTML comments, and lines that read as slash commands in the model text, so the review notifies no one and triggers no bot. Findings that do not land on a changed line go into the review body instead of an inline comment.

Large pull requests may be reviewed in part. The result says so when GitHub withheld a file's patch, when ProPR's size budget left files out, or when GitHub listed only the first 3,000 changed files. ProPR's publication budget can also shorten the posted review; the full analysis stays in ProPR.

## Token health

| Status | What to do |
| --- | --- |
| Active | Nothing. |
| Expired | The token passed its expiry date. Connect a new one. |
| Rejected | GitHub no longer accepts the token, it lost the `public_repo` scope, or it now belongs to a different account. Connect a new one. |
| Disconnected | You disconnected it. Connect a token to resume. |

**Check again** asks GitHub about the current token without replacing it. When a token is rejected or disconnected, watched repositories pause and requests that have not started publishing fail.

The token is encrypted with `PROPR_CREDENTIAL_ENCRYPTION_KEY`, which defaults to `SYSTEM_TASK_SECRET` and then `SESSION_SECRET`. If that key changes, ProPR can no longer read the stored token. Settings then shows the token as rejected with that reason, and you connect it again.

## Limits

- One reviewer model per request. To compare models, send separate requests.
- The reviewer sees only what ProPR supplies. It cannot run the code or read other files in the repository.
- A GitHub rate limit during publishing fails the request; retry it once the limit resets.
- A scan that finds more than 5,000 comments changed since the last scan stops and reports it. Turn the watch off and on to restart from the current time.
