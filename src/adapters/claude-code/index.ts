// The anti-corruption layer towards Claude Code: its field names, transcript format
// and output format stop here.
import { Effect, Layer, Schema } from 'effect';
import type { Activity } from '../../core/Activity.ts';
import type { PermissionAnswer } from '../../core/Conversation.ts';
import { HookHost, NOTHING } from '../../runtimes/hook/HookHost.ts';
import { findHostPid, parentAndCommand } from '../../runtimes/process.ts';

const Text = Schema.optional(Schema.NullOr(Schema.String));

const Payload = Schema.Struct({
  session_id: Schema.NonEmptyString,
  source: Text,
  reason: Text,
  last_assistant_message: Text,
  transcript_path: Text,
  stop_hook_active: Schema.optional(Schema.NullOr(Schema.Boolean)),
  tool_name: Text,
  tool_input: Schema.optional(Schema.Unknown),
  tool_use_id: Text,
  // Set when the hook fires inside a subagent.
  agent_id: Text,
});

// One content block per line.
const Line = Schema.Struct({
  type: Schema.Literal('assistant'),
  isSidechain: Schema.optional(Schema.Boolean),
  message: Schema.Struct({
    content: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optional(Schema.String),
        thinking: Schema.optional(Schema.String),
      }),
    ),
  }),
});
const decodeLine = Schema.decodeUnknownOption(Line);

const context = (hookEventName: string, additionalContext: string) => ({
  stdout: { hookSpecificOutput: { hookEventName, additionalContext } },
});

const decision = (answer: PermissionAnswer) =>
  answer.decision === 'allow'
    ? { behavior: 'allow' }
    : { behavior: 'deny', ...(answer.message ? { message: answer.message } : {}) };

const claudePid = () => Number(process.env.CLAUDE_PID) || findHostPid();

// T3 Code runs a conversation through the SDK, so Claude Code calls it unattended though
// a person is there. Not theirs: the threads T3 Code opens for work an agent hands out
// (`thread:delegated-task:…`, `thread:subagent:…`; a conversation moved from another
// machine is `thread:import:…`), and a `claude -p` started inside a conversation, which
// inherits its environment but has no way to ask for permission.
export const isT3Conversation = (env: NodeJS.ProcessEnv, command: () => string): boolean =>
  env.CLAUDE_CODE_ENTRYPOINT === 't3-code' &&
  !!env.T3CODE_THREAD_ID &&
  !/^thread:(delegated-task|subagent):/.test(env.T3CODE_THREAD_ID) &&
  /\s--permission-prompt-tool[= ]stdio(\s|$)/.test(command());

// T3 Code's own process when this is a conversation there, else null. Read once, as the
// hook begins: claude may be gone before the hook is done, and the answer must not change.
let t3Pid: number | null | undefined;
const t3CodePid = (): number | null => {
  if (t3Pid !== undefined) return t3Pid;
  let host: ReturnType<typeof parentAndCommand> = null;
  const conversation = isT3Conversation(process.env, () => {
    host = parentAndCommand(claudePid());
    return host?.command ?? '';
  });
  return (t3Pid = conversation ? ((host as { parent: number } | null)?.parent ?? null) : null);
};

export const ClaudeCode = Layer.succeed(HookHost)(
  HookHost.of({
    id: 'claude-code',
    author: 'Claude Code',
    // Claude Code names its own pid.
    pid: Effect.sync(claudePid),
    // T3 Code ends and resumes `claude` between turns of one conversation.
    appPid: Effect.sync(t3CodePid),
    appThread: Effect.sync(() => (t3CodePid() === null ? null : (process.env.T3CODE_THREAD_ID ?? null))),
    unattended: Effect.sync(
      () =>
        (process.env.CLAUDE_CODE_ENTRYPOINT ?? '').startsWith('sdk') ||
        (process.env.CLAUDE_CODE_SESSION_ATTENDED === '0' && t3CodePid() === null),
    ),
    waitsForHooks: false,
    payload: (raw) =>
      Schema.decodeUnknownEffect(Payload)(raw).pipe(
        Effect.map((p) => ({
          sessionId: p.session_id,
          source: p.source,
          reason: p.reason,
          finalText: p.last_assistant_message,
          transcriptPath: p.transcript_path,
          toolName: p.tool_name,
          toolInput: p.tool_input,
          toolUseId: p.tool_use_id,
          inSubagent: !!p.agent_id,
          turnContinued: p.stop_hook_active,
        })),
      ),
    activitiesOf: (row) => {
      const line = decodeLine(row);
      if (line._tag === 'None' || line.value.isSidechain) return [];
      return line.value.message.content.flatMap((block): Activity[] => {
        if (block.type === 'text' && block.text) return [{ kind: 'text', text: block.text }];
        // Claude Code never keeps the reasoning itself: an update or a summary of it, or
        // nothing (the `thinkingDisplay` of the line, set by `showThinkingSummaries`).
        if (block.type === 'thinking' && block.thinking) {
          return [{ kind: 'reasoning', form: 'summary', text: block.thinking }];
        }
        return [];
      });
    },
    tell: (kind, text) => context(kind === 'session-start' ? 'SessionStart' : 'UserPromptSubmit', text),
    resume: (reason) => ({ stdout: { decision: 'block', reason } }),
    passTool: NOTHING,
    permission: (answer) => ({
      stdout: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: decision(answer) } },
    }),
    toolsThatAskTheUser: ['AskUserQuestion', 'ExitPlanMode'],
    // asyncRewake: a hook that exits 2 wakes the session with its stderr.
    wakesFromWait: (wake) => ({ stdout: {}, wake }),
  }),
);
