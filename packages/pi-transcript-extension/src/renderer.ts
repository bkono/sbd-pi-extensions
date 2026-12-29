import type { ExtensionUIContext, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  MouseRegion,
  Text,
  truncateToWidth,
  visibleWidth,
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
  return {
    invalidate() {},
    render(width) {
      const { activity, outcomes, notices } = group.summary();
      const indent = " ".repeat(pad);
      const lines = [...activity, ...notices].map(({ text, tone }, i) => {
        const first = i === 0 && (activity.length || !outcomes.length);
        const icon = first && group.open ? "▾" : icons[tone];
        const label = theme.fg(tone === "success" ? "muted" : tone, text);
        return `${indent}${theme.fg(tone, icon)} ${label}`;
      });
      if (outcomes.length) {
        // Reserve the count before truncating a long path. Never replace a live notice.
        const separator = theme.fg("muted", " · ");
        const counts = outcomes.map(({ tone, text }) => theme.fg(tone, text)).join(separator);
        const room = width - visibleWidth(separator + counts);
        if (activity.length && room > pad + 3) {
          lines[0] = truncateToWidth(lines[0], room, "…") + separator + counts;
        } else {
          const marker =
            group.open && visibleWidth(counts) + pad + 2 <= width ? theme.fg("muted", "▾ ") : "";
          lines.splice(0, activity.length ? 1 : 0, indent + marker + counts);
        }
      }
      return lines.map((line) => truncateToWidth(line, width, "…"));
    },
  };
}

function foldable(frame: Container, group: Group): Component {
  // Let nested controls handle clicks first, then toggle the group instead of letting
  // Pi's outer mouse region pin just one tool row open.
  return new MouseRegion(frame, (event) => {
    if (event.type !== "click" || event.button !== "left") return;
    group.toggle();
    return { handled: true };
  });
}

function footer(group: Group, row: Row, theme: Theme, pad: number): Component {
  return {
    invalidate() {},
    render(width) {
      // A streaming group can grow without rebuilding its previous last row.
      if (group.members.at(-1) !== row) return [];
      return [truncateToWidth(" ".repeat(pad) + theme.fg("accent", "▴ Collapse group"), width)];
    },
  };
}

function update(row: Row, context: Context, details: unknown, output: string) {
  row.group?.invalidate();
  const { args, isError, isPartial } = context;
  const { calls, error } = record(details);
  const actions = activity(row.name, args, details);
  const nested = row.name === "codemode" && Array.isArray(calls) && calls.length > 0;
  row.actions = nested ? actions : [];
  row.notices = [];
  if (row.name === "orchestrate" && isError) {
    row.notices.push({ tone: "error", text: `Failed orchestrate${output ? ` · ${output}` : ""}` });
  } else if (isError || (!isPartial && error && row.name !== "orchestrate")) {
    // A rejected nested call can also fail its script. Count the operation once,
    // but keep a script failure after otherwise successful calls visible.
    if (!row.actions.some((a) => a.status === "error"))
      row.actions.push({ name: row.name, subject: "", status: "error" });
  } else if (isPartial) {
    if (row.actions.some((a) => a.status === "running")) return;
    const subject = row.name === "codemode" ? row.name : actions[0].subject || row.name;
    const verb = context.executionStarted ? "Running" : "Pending";
    row.notices.push({ tone: "warning", text: `${verb} ${subject}` });
  } else if (row.name === "orchestrate") {
    row.notices = registrations(details);
    if (!row.notices.length)
      row.notices.push({ tone: "warning", text: output || "Orchestration result unavailable" });
  } else {
    row.actions = actions;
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

export function wrap(
  transcript: Transcript,
  native: ToolRenderers,
  ui: Pick<ExtensionUIContext, "getToolsExpanded">,
): ToolRenderers {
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
        // Pi redraws every row on global expansion. Retire local overrides now so
        // global collapse closes everything, without intercepting the user's keybinding.
        if (ui.getToolsExpanded()) group.open = false;
        else if (transcript.density !== "native" && !context.expanded) {
          if (group.members.find((r) => r.invalidate) === row) {
            frame.addChild(header(group, theme, context.outputPad));
          }
          if (!group.open) return foldable(frame, group);
        }
      }
      const expanded = context.expanded || !!group?.open;
      slots.body = shell(native, theme, context);
      slots.call = renderCall(args, theme, { ...context, expanded, lastComponent: slots.call });
      slots.body.addChild(slots.call);
      frame.addChild(slots.body);
      if (row && group?.open) {
        frame.addChild(footer(group, row, theme, context.outputPad));
        return foldable(frame, group);
      }
      return frame;
    },
    renderResult(result, options, theme, context) {
      const slots: Slots | undefined = context.state?.transcript;
      if (!slots) return renderResult(result, options, theme, context);
      const row = transcript.row(context.toolCallId);
      if (row) {
        const first =
          row.name === "orchestrate" ? result.content.find((c) => c.type === "text") : undefined;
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
