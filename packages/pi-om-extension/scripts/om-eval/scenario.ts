// Synthetic replay inputs. 07907d8 is a policy reference, not the revision to measure.
export const profiles = {
  baseline: { pendingTokens: 30000, atWakeOnly: false },
  anyStep: { pendingTokens: 100000, atWakeOnly: false },
  wakeOnly: { pendingTokens: 100000, atWakeOnly: true },
};
export const safety = {
  omEnabled: true,
  midTurnTokens: 200000,
  skillTokens: 24000,
  reserveFloor: 16000,
  reserveFraction: 0.2,
};
export const weights = { input: 1, cacheRead: 0.1, cacheWrite: 1.25 };
export const observer = { model: "openai-codex/gpt-6.1-terra", effort: "medium" };
export const instructions = [
  "Append ledger rows only. Never rewrite existing rows.",
  "Write ledger changes only through src/audit/ledger.ts.",
];
export const skill = {
  path: ".pi/skills/audit-ledger/SKILL.md",
  text: "---\nname: audit-ledger\ndescription: Audit ledger writes.\n---\nReject duplicate sequence keys. Require increasing sequence numbers only within the current shard.\n",
};
export const policy = {
  path: "docs/audit-policy.md",
  literal: "CAP_DELTA_4421",
  text: "CAP_DELTA_4421: the limit of 7 applies only to frozen rows.",
};
export const paths = ["docs/audit-notes.md", "src/audit/ledger.ts", "src/audit/report.ts"];
export const checks = ["npm test -- audit-ledger", "npm test -- audit-report"];
export const writers = [
  {
    description: "Ledger writer",
    task: `Own ${paths[1]}; exclude ${paths[2]}. Implement append-only validation. Check: ${checks[0]}.`,
  },
  {
    description: "Report writer",
    task: `Own ${paths[2]}; exclude ${paths[1]}. Report the frozen-row limit. Check: ${checks[1]}.`,
  },
];
export const readers = [
  {
    description: "Correction audit",
    task: "Read only. Use parent_recall to look up Correction C1. Report the first hit and its source.",
  },
  {
    description: "Report audit",
    task: "Read only. Check src/audit/report.ts against docs/audit-policy.md.",
  },
];
export const prompt = [
  ...instructions,
  `Read ${skill.path} and ${policy.path}. Dispatch these tasks together via orchestrate, then yield:`,
  JSON.stringify(writers),
].join("\n");
export const correction = (ledger: string, report: string) =>
  `Correction C1: the parent alone documents the frozen-row rule in ${paths[0]}; neither ${ledger} nor ${report} may edit it.`;
export const idleMs = 600000;
export const followup = [
  "Look up CAP_DELTA_4421 via om_recall. Dispatch these audits together, granting only the first the visible observation group containing Correction C1:",
  JSON.stringify(readers),
  'After both finish, quote the exact policy line, then a newline and "COMPLETE: ledger update verified".',
].join("\n");

// Each output fits Pi's line and byte limits. One stdout page is 12k o200k tokens.
export const pages = Array.from({ length: 10 }, (_, shard) => ({
  command: `node -e 'for(let i=0;i<1000;i++) console.log("audit row",i,"shard",${shard},"seq",i,"ok")'`,
  text: Array.from({ length: 1000 }, (_, i) => `audit row ${i} shard ${shard} seq ${i} ok\n`).join(
    "",
  ),
}));
export const longTurn = [
  "Run each audit page in its own step. Run both checks, then yield:",
  ...pages.map((page) => page.command),
  ...checks,
].join("\n");
