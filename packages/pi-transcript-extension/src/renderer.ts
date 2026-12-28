import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  MouseRegion,
  Text,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { activity, line, record } from "./activity.js";
import { registrations } from "./minions.js";
import type { Group, Row, Transcript } from "./transcript.js";

type Context = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

// Pi caches each slot independently. Never pass a folded component to a native renderer
// as lastComponent: e.g. bash expects Text, codemode expects a Container.
interface Slots {
  call?: Component;
  result?: Component;
  body?: Box | Container;
  streaming?: boolean;
}

function header(group: Group, theme: Theme, pad: number): Component {
  const icons = { error: "✗", warning: "…", success: "◆", muted: "◈" };
  return new MouseRegion(
    {
      invalidate() {},
      render(width) {
        const labels = group.labels();
        return labels.map(({ text, tone }, i) => {
          const icon = i === 0 && group.open ? "▾" : icons[tone];
          const label = theme.fg(tone === "success" ? "muted" : tone, text);
          return truncateToWidth(`${" ".repeat(pad)}${theme.fg(tone, icon)} ${label}`, width);
        });
      },
    },
    (event) => {
      if (event.type !== "click" || event.button !== "left") return;
      group.toggle();
      return { handled: true };
    },
  );
}

function update(row: Row, context: Context, details: unknown, output: string) {
  row.group?.invalidate();
  const { args, isError, isPartial } = context;
  const { calls, error } = record(details);
  const actions = activity(row.name, args, details);
  row.actions = [];
  row.notices = [];
  const subject = row.name === "codemode" ? row.name : actions[0].subject || row.name;
  if (isError) {
    row.notices.push({ tone: "error", text: `Failed ${subject}${output ? ` · ${output}` : ""}` });
  } else if (isPartial) {
    const verb = context.executionStarted ? "Running" : "Pending";
    row.notices.push({ tone: "warning", text: `${verb} ${subject}` });
  } else if (row.name === "orchestrate") {
    row.notices = registrations(details);
    if (!row.notices.length)
      row.notices.push({ tone: "warning", text: output || "Orchestration result unavailable" });
  } else if (error) {
    row.notices.push({ tone: "error", text: `Failed ${subject} · ${line(error)}` });
  } else {
    row.actions = actions;
    return;
  }
  // Scripts can fail after making real edits, or catch a failed call and succeed.
  if (row.name === "codemode" && Array.isArray(calls) && calls.length) {
    row.actions = actions;
    if (isPartial && actions.some((action) => action.status === "running")) row.notices = [];
  }
}

function shell(native: ToolRenderers, theme: Theme, context: Context) {
  if (native.renderShell === "self") return new Container();
  const color = context.isPartial
    ? "toolPendingBg"
    : context.isError
      ? "toolErrorBg"
      : "toolSuccessBg";
  return new Box(context.outputPad, 1, (text) => theme.bg(color, text));
}

export function wrap(transcript: Transcript, native: ToolRenderers): ToolRenderers {
  const { renderCall, renderResult } = native;
  if (!renderCall || !renderResult) return native;
  return {
    renderShell: "self",
    renderCall(args, theme, context) {
      let slots: Slots | undefined = context.state?.transcript;
      if (!slots) {
        // Pi's TUI constructor initializes a row with both flags still false. HTML export
        // reuses this resolver with fresh state and both flags already true; pass those
        // slots through without touching the transcript.
        if (context.executionStarted || context.argsComplete) {
          return renderCall(args, theme, context);
        }
        slots = {};
        context.state.transcript = slots;
      }
      const row = transcript.row(context.toolCallId);
      const group = row?.group;
      const frame = new Container();
      slots.body = undefined;
      if (!row && context.isPartial && !context.expanded && transcript.density !== "native") {
        // Streaming arguments precede message_end. Never flash the script or write body.
        return new Text(theme.fg("dim", "… Preparing tool call"), context.outputPad, 0);
      }
      if (row && group) {
        row.invalidate = context.invalidate;
        if (context.isPartial) update(row, context, undefined, "");
        if (transcript.density !== "native" && !context.expanded) {
          if (group.members.find((r) => r.invalidate) === row) {
            frame.addChild(header(group, theme, context.outputPad));
          }
          if (!group.open) return frame;
        }
      }
      const expanded = context.expanded || !!group?.open;
      slots.body = shell(native, theme, context);
      slots.call = renderCall(args, theme, { ...context, expanded, lastComponent: slots.call });
      slots.body.addChild(slots.call);
      frame.addChild(slots.body);
      return frame;
    },
    renderResult(result, options, theme, context) {
      const slots: Slots | undefined = context.state?.transcript;
      if (!slots) return renderResult(result, options, theme, context);
      const row = transcript.row(context.toolCallId);
      if (row) {
        const first = result.content.find((c) => c.type === "text");
        const output = first?.type === "text" ? line(first.text.slice(0, 300)) : "";
        update(row, context, result.details, output);
      }
      // A native renderer which saw a partial result needs the final update even if
      // the user folded it in the meantime (bash and codemode stop timers here).
      if (slots.body || (slots.streaming && !options.isPartial)) {
        const expanded = context.expanded || !!row?.group?.open;
        slots.streaming = options.isPartial;
        slots.result = renderResult(result, { ...options, expanded }, theme, {
          ...context,
          expanded,
          lastComponent: slots.result,
        });
        slots.body?.addChild(slots.result);
      }
      return new Container();
    },
  };
}
