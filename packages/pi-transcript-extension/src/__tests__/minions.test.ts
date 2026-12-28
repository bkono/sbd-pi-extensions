import { stripVTControlCharacters } from "node:util";
import { CustomMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it } from "vitest";
import { lifecycle } from "../minions.js";
import { Transcript } from "../transcript.js";

beforeAll(() => initTheme("dark", false));

type CustomMessage = ConstructorParameters<typeof CustomMessageComponent>[0];

const message: CustomMessage = {
  role: "custom",
  customType: "minion-lifecycle",
  content: "Orchestration update: sample review data",
  display: true,
  details: {
    changed: [{ eventClass: "settled", description: "Review changes" }],
    changedCount: 1,
    overlaps: [],
  },
  timestamp: 1,
};

function custom(transcript: Transcript, source: CustomMessage = message) {
  return new CustomMessageComponent(source, lifecycle(transcript), undefined, 1);
}

function plain(source: CustomMessage = message) {
  return new CustomMessageComponent(source, undefined, undefined, 1);
}

function view(component: CustomMessageComponent) {
  return stripVTControlCharacters(component.render(80).join("\n"));
}

function lines(component: CustomMessageComponent) {
  return component.render(80).map(stripVTControlCharacters);
}

const theme = { fg: (_: string, text: string) => text };
const options = { expanded: false, outputPad: 1 };

describe("minion lifecycle rendering", () => {
  it("switches a cached completion to native density and back without invalidating Pi", () => {
    const transcript = new Transcript();
    const component = custom(transcript);
    const native = plain();

    expect(view(component)).toContain("✓ Completed Review changes");
    expect(view(component)).not.toContain("sample review data");

    transcript.setDensity("native");
    expect(lines(component)).toEqual(lines(native));

    transcript.setDensity("compact");
    expect(view(component)).toContain("✓ Completed Review changes");
    expect(view(component)).not.toContain("sample review data");
  });

  it("switches a completion built at native density when compact density is selected later", () => {
    const transcript = new Transcript();
    transcript.setDensity("native");
    const component = custom(transcript);
    const native = plain();

    expect(lines(component)).toEqual(lines(native));

    transcript.setDensity("compact");
    expect(view(component)).toContain("✓ Completed Review changes");
    expect(view(component)).not.toContain("sample review data");

    transcript.setDensity("grouped");
    expect(view(component)).toContain("✓ Completed Review changes");
  });

  it("leaves expanded, failed, mail, overlap, and partial lifecycle packets to Pi", () => {
    const transcript = new Transcript();
    const renderer = lifecycle(transcript);
    expect(renderer(message, { ...options, expanded: true }, theme)).toBeUndefined();

    for (const details of [
      {
        changed: [{ eventClass: "settled", description: "Review changes", error: "failed" }],
        changedCount: 1,
        overlaps: [],
      },
      {
        changed: [{ eventClass: "parentMessage", description: "Review changes" }],
        changedCount: 1,
        overlaps: [],
      },
      {
        changed: [{ eventClass: "settled", description: "Review changes" }],
        changedCount: 1,
        overlaps: [{ childId: "a" }],
      },
      {
        changed: [{ eventClass: "settled", description: "Review changes" }],
        changedCount: 2,
        overlaps: [],
      },
      {
        changed: [{ eventClass: "settled", description: "Review changes" }],
        changedCount: 1,
        overlaps: [],
        stillRunningCount: 0,
        omittedOverlapCount: 1,
      },
    ]) {
      expect(renderer({ ...message, details }, options, theme)).toBeUndefined();
    }
  });
});
