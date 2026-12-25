# Claude Code

## Install

```sh
claude plugin marketplace add pixling/agent-kit
claude plugin install pixling-proxy@pixling
npx skills add pixling/agent-kit -a claude-code   # optional: the skills
```

Start a new session afterwards; a running one does not load new hooks.

For the resident to also react to each reply, cheering when the work is done or
tilting its head at a question, turn reactions on in the settings
([reactions](https://pixling.app/docs/plugins/#reactions)). There is nothing else to install.

## What works

| What | How |
| --- | --- |
| Your reply to the agent | Any time. An `asyncRewake` hook waits for what you type and wakes the session, even when it is idle |
| What the agent writes | As it goes: the text before each tool call (`PreToolUse`, async, read from the transcript), and the reply at the end of the turn (`Stop`). `show` in the settings decides which of it shows. Tool names come from `PreToolUse` |
| Permission prompts | Asked on the resident (`PermissionRequest`). No answer within `permissionWaitMs`: Claude Code asks as usual |
| Auto-stow on exit | On by default (`stowOnExit`). Takes the resident off the desk immediately on `SessionEnd` (`/exit`, `/clear`, `/resume`, `SIGTERM`), and within a couple of seconds via the shared host watcher if Claude Code is force-killed (`SIGKILL` / closed terminal). `claude --resume` brings the same one back |

## Limits

- A waiting hook lasts up to 6 hours. After that, what you type reaches the agent
  with your next prompt.
- `/clear` starts a new session, so a new resident appears. With `stowOnExit` on
  (the default), the old one leaves the desk, and returns if you later run
  `claude --resume` on that same session id. Only a resident you put away yourself
  stays away. Set `stowOnExit: false` to keep finished sessions' residents on the desk.
- In T3 Code, each conversation you open gets a resident. T3 Code restarts
  Claude Code between turns, so the resident stays until you settle, archive or
  delete the conversation, T3 Code quits, you `/clear`, or you put it away yourself.
  It leaves within about 15 seconds of settling, and comes back with your next message there. Work an agent hands to another thread
  gets none. After you quit and reopen T3 Code, a conversation from before gets its
  resident back when it goes on.
- `claude -p` and SDK runs get no resident, so workers an agent starts do not
  fill the desk. Set `unattended: true` to bind one anyway (replies show, but
  nothing wakes the session).
