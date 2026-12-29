import {
  CustomMessageComponent,
  type MessageRenderer,
  type MessageRenderOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, Spacer, Text } from "@earendil-works/pi-tui";
import { line, record } from "./activity.js";
import type { Label, Transcript } from "./transcript.js";

type Message = Parameters<MessageRenderer>[0];

/** Pi caches custom message components, so density is resolved when rendering, not when built. */
class LifecycleMessage implements Component {
  private folded?: Component;
  private native?: CustomMessageComponent;

  constructor(
    private readonly transcript: Transcript,
    private readonly message: Message,
    private readonly options: MessageRenderOptions,
    private readonly foldedContent: () => Component,
  ) {}

  render(width: number): string[] {
    if (this.transcript.density !== "native") {
      this.folded ??= this.foldedContent();
      return this.folded.render(width);
    }
    if (!this.native) {
      this.native = new CustomMessageComponent(
        this.message,
        undefined,
        undefined,
        this.options.outputPad,
      );
      // The outer CustomMessageComponent already renders the leading spacer.
      const first = this.native.children[0];
      if (first instanceof Spacer) this.native.removeChild(first);
    }
    return this.native.render(width);
  }

  invalidate() {
    this.folded?.invalidate();
    this.native?.invalidate();
  }
}

/** Registration is not completion. Keep rejections alongside any accepted siblings. */
export function registrations(details: unknown): Label[] {
  const { accepted, rejected } = record(details);
  if (!Array.isArray(accepted) || !Array.isArray(rejected)) return [];
  return [
    ...accepted.map((item): Label => {
      const { childId, description } = record(item);
      return { tone: "muted", text: `Started ${line(description) || line(childId) || "minion"}` };
    }),
    ...rejected.map(
      (item): Label => ({
        tone: "error",
        text: `Rejected ${line(record(item).reason) || "minion"}`,
      }),
    ),
  ];
}

/** Hand mail, conflicts, failures, partial packets and unknown formats back to Pi in full. */
export function lifecycle(transcript: Transcript): MessageRenderer {
  return (message, options, theme) => {
    const data = record(message.details);
    const changed = data.changed;
    if (
      options.expanded ||
      !Array.isArray(changed) ||
      !changed.length ||
      data.changedCount !== changed.length ||
      data.omittedOverlapCount ||
      !Array.isArray(data.overlaps) ||
      data.overlaps.length
    )
      return undefined;
    const labels: string[] = [];
    for (const item of changed) {
      const child = record(item);
      const task = line(child.description) || line(child.displayName) || line(child.childId);
      if (child.eventClass !== "settled" || child.error || !task) return undefined;
      labels.push(`${theme.fg("success", "✓ Completed")} ${theme.fg("muted", task)}`);
    }
    if (typeof data.stillRunningCount === "number" && data.stillRunningCount > 0) {
      labels.push(theme.fg("dim", `${data.stillRunningCount} still running`));
    }
    return new LifecycleMessage(
      transcript,
      message,
      options,
      () => new Text(labels.join("\n"), options.outputPad, 0),
    );
  };
}
