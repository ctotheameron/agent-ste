// Every rule call goes through src/host/lint.mjs. The hook in bin/ste-hook.mjs
// calls the same module, so the two hosts cannot drift apart.
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { loadConfig } from "./src/host/config.mjs";
import {
  check,
  commitSubject,
  editSubject,
  fileSubject,
  format,
  lint,
  newEngine,
  promptText,
  replyFaults,
  replySubject,
  ruleNames,
  summarise,
} from "./src/host/lint.mjs";

// Reads `.ste.json` from the project, if the project holds one. A broken file
// gives a warning and the built-in severities. Blocking every write over a
// setting file is worse than reading the defaults.
function settings() {
  try {
    return { config: loadConfig(process.cwd(), ruleNames()) };
  } catch (error) {
    return { config: { rules: {} }, fault: error.message };
  }
}

// Strict mode text for layer 1. The `say` tool is a tool call. A tool call is
// the one thing this API can block, and prose in a plain reply is not.
const STRICT_NOTE = [
  "## Simplified Technical English: strict mode",
  "",
  "Send every user-facing reply through the `say` tool.",
  "Call `say` directly. Do not call it through codemode or another tool.",
  "Write no prose outside that tool.",
  "",
  "You can call `ste_lint` directly or through codemode before you call `say`.",
  "A hard violation blocks the call before the user reads the text.",
  "Read the reason, rewrite the text, then call the tool again.",
].join("\n");

// A cap on same-run notes. Each note needs a new violation, and the cap stops a
// long run from filling the context with notes.
const NOTE_CAP = 3;

const STE_TOOLS = ["ste_lint", "say"];

export default function steExtension(pi) {
  const { config, fault } = settings();
  const compiled = newEngine(config);
  let enabled = true;
  let strict = false;

  if (fault) {
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(`STE config: ${fault}`, "warn");
      return undefined;
    });
  }

  function report(ctx, violations) {
    const { hard, soft } = summarise(violations);
    ctx.ui.setStatus(
      "ste",
      hard + soft === 0 ? "STE ✓" : `STE ${hard} hard / ${soft} soft`,
    );
  }

  // The model reads an active `say` or `ste_lint` as "STE is on", so off must
  // remove them from the tool list too.
  function setTools(on) {
    const others = pi.getActiveTools().filter((name) => !STE_TOOLS.includes(name));
    pi.setActiveTools(on ? [...others, ...STE_TOOLS] : others);
  }

  pi.registerCommand("ste", {
    description: "Toggle STE enforcement. Use \"strict\" to gate every reply.",
    handler: async (args, ctx) => {
      const word = args.trim().toLowerCase();
      if (word === "strict" || word === "strict on") {
        enabled = true;
        strict = true;
        setTools(true);
        ctx.ui.notify("STE strict: send every reply through the say tool", "info");
        return;
      }
      if (word === "strict off") {
        strict = false;
        ctx.ui.notify("STE strict off", "info");
        return;
      }
      enabled = word === "" ? !enabled : word !== "off";
      setTools(enabled);
      if (!enabled) {
        strict = false;
        ctx.ui.setStatus("ste", undefined);
      }
      ctx.ui.notify(`STE ${enabled ? "enabled" : "disabled"}`, "info");
    },
  });

  pi.registerTool({
    name: "ste_lint",
    label: "STE lint",
    description:
      "Check text against Simplified Technical English. Use this before you " +
      "write prose, a comment, or a commit message.",
    // A TypeBox schema is a plain JSON Schema object at runtime. Writing it out
    // drops the `typebox` import, which pi supplies but a local test runner does
    // not.
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "The text to check" },
      },
      required: ["text"],
    },
    async execute(_id, params) {
      const violations = lint(compiled, params.text);
      const { hard, soft } = summarise(violations);
      return {
        content: [
          {
            type: "text",
            text:
              violations.length === 0
                ? "No violation."
                : `${hard} hard, ${soft} soft:\n${format(violations)}`,
          },
        ],
        details: { violations },
      };
    },
  });

  // The gate for strict mode. The text goes back to the user unchanged, so a
  // clean call reads as a normal reply.
  pi.registerTool({
    name: "say",
    label: "Say",
    exposure: "model-only",
    description:
      "Send prose to the user. In STE strict mode, use this for every reply. " +
      "Call this tool directly, not through codemode or another tool. " +
      "A hard Simplified Technical English violation blocks the call. " +
      "For a final answer, call this tool alone with final: true. " +
      "Do not repeat this visible reply in assistant text.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "The reply text" },
        final: {
          type: "boolean",
          description: "End the turn after this final reply. Omit for progress messages.",
        },
      },
      required: ["text"],
    },
    async execute(_id, params) {
      return {
        content: [{ type: "text", text: params.text ?? "" }],
        terminate: params.final === true,
      };
    },
    renderShell: "self",
    renderCall() {
      return new Container();
    },
    renderResult(result, { isPartial }, theme, context) {
      if (isPartial) return new Container();

      const text = result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");

      return context.isError
        ? new Text(theme.fg("error", text), 1, 0)
        : new Markdown(text, 1, 0, getMarkdownTheme());
    },
  });

  // Layer 1: the rules reach the model, built from the same table the linter uses.
  pi.on("before_agent_start", (event) => {
    // Pi before 0.86.0 has no prompt sections.
    const sections = event.systemPromptOptions?.sections;
    if (!enabled) {
      return undefined;
    }
    const parts = [promptText(compiled)];
    if (strict) {
      parts.push(STRICT_NOTE);
    }
    const text = parts.join("\n\n");
    if (sections) {
      sections.ste = text;
      return undefined;
    }
    // An older pi gets the rules at the end of the prompt.
    return { systemPrompt: `${event.systemPrompt}\n\n${text}` };
  });

  // Layer 2: a hard violation blocks the write, and the reason tells the model
  // exactly what to change.
  pi.on("tool_call", (event, ctx) => {
    if (!enabled) {
      return undefined;
    }

    const target = subjectOf(event);
    if (!target) {
      return undefined;
    }

    const result = check(compiled, target);
    report(ctx, result.violations);
    return result.reason === undefined
      ? undefined
      : { block: true, reason: result.reason };
  });

  // Layer 3: check my own replies.
  //
  // It does not rewrite the text, because a mechanical rewrite of prose can
  // change the meaning. It does not block either, because message_end cannot
  // force a retry. Instead it feeds the violations back into context, so the
  // next turn sees exactly what was wrong.
  let pending = [];
  let notes = 0;

  // A custom message is not an assistant message, so a note is never linted and
  // cannot answer itself. Each note needs a new violation, and NOTE_CAP bounds
  // the count for one run.
  function flush(mode) {
    if (pending.length === 0) {
      return;
    }
    if (mode === "steer" && notes >= NOTE_CAP) {
      return;
    }
    const violations = pending;
    pending = [];
    if (mode === "steer") {
      notes += 1;
    }
    pi.sendMessage(
      {
        customType: "ste-violation",
        content:
          `Your previous reply broke Simplified Technical English ` +
          `${violations.length} time(s):\n${format(violations)}\n` +
          "Correct this in your next reply. Do not apologise for it.",
        display: true,
        details: { violations },
      },
      { deliverAs: mode },
    );
  }

  pi.on("message_end", (event, ctx) => {
    if (!enabled || event.message.role !== "assistant") {
      return undefined;
    }
    const parts = event.message.content ?? [];
    const text = parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    if (text.trim() !== "") {
      const violations = lint(compiled, text);
      report(ctx, violations);
      // `replyReport` in the settings picks the severity this note carries. The
      // default holds a heuristic quiet, since a soft rule such as passive
      // voice would otherwise send a note on almost every turn.
      pending.push(...replyFaults(compiled, replySubject(text) ?? { text }));
    }

    // A message that calls a tool keeps the run alive. "steer" then lands before
    // the next model call, so the same run corrects itself.
    if (parts.some((part) => part.type === "toolCall")) {
      flush("steer");
    }
    return undefined;
  });

  // The last prose reply of a run has no tool call, so nothing follows it in the
  // same run. "nextTurn" holds that note for the next prompt.
  pi.on("agent_settled", () => {
    if (!enabled) {
      return undefined;
    }
    flush("nextTurn");
    notes = 0;
    return undefined;
  });

  pi.on("session_shutdown", (_event, ctx) => {
    ctx.ui.setStatus("ste", undefined);
    pending = [];
  });
}

/** What, if anything, the linter should read from this tool call. */
function subjectOf(event) {
  const input = event.input ?? {};
  if (event.toolName === "write") {
    return fileSubject(input.path ?? "", input.content ?? "");
  }
  if (event.toolName === "edit") {
    const edits = input.edits ?? [];
    return editSubject(
      input.path ?? "",
      edits.map((edit) => edit.newText ?? ""),
    );
  }
  if (event.toolName === "say") {
    return replySubject(input.text ?? "");
  }
  if (event.toolName === "bash") {
    return commitSubject(input.command ?? "");
  }
  return undefined;
}
