import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

import { OM_RECALL_TOOL } from "./recall-tool.js";
import type { OMInvalidationReason } from "./session-control.js";

/** pi-minions' contribution protocol. Strings mirror pi-minions README; no private import. */
export const MINIONS_HELLO_EVENT = "pi-minions:hello";
export const MINIONS_READY_EVENT = "pi-minions:ready";
export const MINIONS_CONTRIBUTE_EVENT = "pi-minions:contribute";
export const OM_MINIONS_SOURCE = "@solvedbydev/pi-om-extension";

/** Parent lifecycle event for observers (e.g. future per-dispatch parent recall grants). */
export const OM_INVALIDATE_EVENT = "pi-om:invalidate";

export type { OMInvalidationReason };

export interface ParentSessionAccess {
  readonly sessionId: string;
  branch(): SessionEntry[];
  entries(): SessionEntry[];
}

export interface OMInvalidation {
  source: typeof OM_MINIONS_SOURCE;
  reason: OMInvalidationReason;
  sessionId?: string;
}

export interface MinionsBinding {
  /** Per-instance current parent session/branch access. Never process-global. */
  setParent(access: ParentSessionAccess): void;
  currentParent(): ParentSessionAccess | undefined;
  invalidate(reason: OMInvalidationReason, sessionId?: string): void;
  onInvalidate(listener: (event: OMInvalidation) => void): () => void;
  dispose(): void;
}

/**
 * Bind om_recall as a parent-only tool through Minions' HELLO/READY handshake. Works in
 * either load order: minions emits READY to our HELLO, or we observe its READY directly.
 */
export function connectMinions(pi: Pick<ExtensionAPI, "events">): MinionsBinding {
  let parent: ParentSessionAccess | undefined;
  const listeners = new Set<(event: OMInvalidation) => void>();
  const contribute = () => {
    pi.events.emit(MINIONS_CONTRIBUTE_EVENT, {
      source: OM_MINIONS_SOURCE,
      parentOnlyTools: [OM_RECALL_TOOL],
    });
  };
  if (typeof pi.events.on === "function") {
    pi.events.on(MINIONS_READY_EVENT, () => contribute());
  }
  if (typeof pi.events.emit === "function") {
    pi.events.emit(MINIONS_HELLO_EVENT, undefined);
  }
  return {
    setParent(access) {
      parent = access;
    },
    currentParent() {
      return parent;
    },
    invalidate(reason, sessionId = parent?.sessionId) {
      if (parent && (!sessionId || parent.sessionId === sessionId)) parent = undefined;
      const event: OMInvalidation = { source: OM_MINIONS_SOURCE, reason, sessionId };
      if (typeof pi.events.emit === "function") pi.events.emit(OM_INVALIDATE_EVENT, event);
      for (const listener of [...listeners]) listener(event);
    },
    onInvalidate(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      parent = undefined;
      listeners.clear();
    },
  };
}
