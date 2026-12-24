/**
 * Vendored from @mastra/memory@1.41.0 (Apache-2.0), src/processors/observational-memory.
 * Copyright Mastra AI, Inc. Licensed under the Apache License, Version 2.0.
 * Local changes are limited to import paths, Mastra-only types, and exact serialized
 * source-chunk lineage that survives reflection folds without inference from ranges or text.
 */
// biome-ignore-all lint: verbatim upstream code

export interface ObservationGroup {
  id: string;
  range: string;
  content: string;
  kind?: string;
  /**
   * Verified source chunk ids carried through reflection folds. Absent on a base
   * chunk group (whose id is the chunk id); an empty list means lineage is unavailable.
   */
  sourceChunks?: string[];
}

interface ReflectionObservationGroupSection {
  heading: string;
  body: string;
}

interface ObservationGroupTag {
  start: number;
  end: number;
  attributeString: string;
  content: string;
}

interface ObservationGroupScan {
  tags: ObservationGroupTag[];
  /**
   * Opening tags of groups that never close before a line-started sibling. Their content is not
   * attributable to the group, so they are not parsed, but the tag text must not leak into
   * stripped or rendered output.
   */
  incompleteOpenings: Array<{ start: number; end: number }>;
}

const OBSERVATION_GROUP_OPEN = "<observation-group";
const OBSERVATION_GROUP_CLOSE = "</observation-group>";
const ATTRIBUTE_PATTERN = /([\w][\w-]*)="([^"]*)"/g;
const REFLECTION_GROUP_SPLIT_PATTERN = /^##\s+Group\s+/m;

function parseObservationGroupAttributes(attributeString: string): Record<string, string> {
  const attributes: Record<string, string> = {};

  for (const match of attributeString.matchAll(ATTRIBUTE_PATTERN)) {
    const [, key, value] = match;
    if (key && value !== undefined) {
      attributes[key] = value;
    }
  }

  return attributes;
}

function isLineStart(observations: string, index: number): boolean {
  return index === 0 || observations[index - 1] === "\n";
}

function scanObservationGroupTags(observations: string): ObservationGroupScan {
  const tags: ObservationGroupTag[] = [];
  const incompleteOpenings: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  // Known closing tag at or after the cursor. Reusing it for successive openings stops malformed
  // input from re-walking the tail of the string once per opening.
  let closeFloor = 0;
  // Next line-started opening at or after the cursor, cached for the same reason.
  let nestedFloor = -1;

  while (cursor < observations.length) {
    const start = observations.indexOf(OBSERVATION_GROUP_OPEN, cursor);
    if (start === -1) break;

    const attributesStart = start + OBSERVATION_GROUP_OPEN.length;
    if (!/\s/.test(observations[attributesStart] ?? "")) {
      cursor = attributesStart;
      continue;
    }

    const openEnd = observations.indexOf(">", attributesStart);
    if (openEnd === -1) break;

    const closeStart = observations.indexOf(
      OBSERVATION_GROUP_CLOSE,
      Math.max(openEnd + 1, closeFloor),
    );
    if (closeStart === -1) {
      // No closing tag remains, so every later opening is unterminated too. Only a line-started
      // opening is a group tag; an inline mention stays content. Parking closeFloor at the end keeps
      // the remaining lookups O(1) instead of re-walking the tail once per opening.
      if (isLineStart(observations, start)) {
        incompleteOpenings.push({ start, end: openEnd + 1 });
      }
      closeFloor = observations.length;
      cursor = openEnd + 1;
      continue;
    }

    // Only a line-started opening can be a nested group: the producer always writes tags on their
    // own lines, so anything else is observation content that happens to mention the tag name.
    // Skip inline mentions so a quoted tag cannot hide a later line-started group.
    if (nestedFloor <= openEnd) {
      const lineOpen = observations.indexOf(`\n${OBSERVATION_GROUP_OPEN}`, openEnd);
      nestedFloor = lineOpen === -1 ? observations.length : lineOpen + 1;
    }
    const nestedStart = nestedFloor;
    if (nestedStart < closeStart) {
      incompleteOpenings.push({ start, end: openEnd + 1 });
      closeFloor = closeStart;
      cursor = nestedStart;
      continue;
    }

    tags.push({
      start,
      end: closeStart + OBSERVATION_GROUP_CLOSE.length,
      attributeString: observations.slice(attributesStart, openEnd),
      content: observations.slice(openEnd + 1, closeStart),
    });
    closeFloor = closeStart;
    cursor = closeStart + OBSERVATION_GROUP_CLOSE.length;
  }

  return { tags, incompleteOpenings };
}

function replaceObservationGroupTags(
  observations: string,
  replace: (tag: ObservationGroupTag) => string,
): string {
  const { tags, incompleteOpenings } = scanObservationGroupTags(observations);
  const parts: string[] = [];
  let cursor = 0;
  let openingIndex = 0;

  // Accepted tags and incomplete openings are discovered left to right, so both lists are sorted
  // and never overlap. Walk them together, skipping the openings that were already consumed.
  const skipIncompleteOpeningsBefore = (limit: number) => {
    while (
      openingIndex < incompleteOpenings.length &&
      incompleteOpenings[openingIndex]!.start < limit
    ) {
      const opening = incompleteOpenings[openingIndex]!;
      openingIndex++;

      if (opening.start < cursor) continue;

      parts.push(observations.slice(cursor, opening.start));
      cursor = opening.end;
    }
  };

  for (const tag of tags) {
    skipIncompleteOpeningsBefore(tag.start);
    parts.push(observations.slice(cursor, tag.start), replace(tag));
    cursor = tag.end;
  }

  skipIncompleteOpeningsBefore(Number.POSITIVE_INFINITY);
  parts.push(observations.slice(cursor));
  return parts.join("");
}

function parseReflectionObservationGroupSections(
  content: string,
): ReflectionObservationGroupSection[] {
  const normalizedContent = content.trim();
  if (!normalizedContent || !REFLECTION_GROUP_SPLIT_PATTERN.test(normalizedContent)) {
    return [];
  }

  return normalizedContent
    .split(REFLECTION_GROUP_SPLIT_PATTERN)
    .map((section) => section.trim())
    .filter(Boolean)
    .map((section) => {
      const newlineIndex = section.indexOf("\n");
      const heading = (newlineIndex >= 0 ? section.slice(0, newlineIndex) : section).trim();
      const body = (newlineIndex >= 0 ? section.slice(newlineIndex + 1) : "").trim();

      return {
        heading,
        body: stripReflectionGroupMetadata(body),
      };
    });
}

function stripReflectionGroupMetadata(body: string): string {
  return body
    .replace(/^_kind:\s*reflection_\s*\n?/m, "")
    .replace(/^_range:\s*`[^`]*`_\s*\n?/m, "")
    .trim();
}

export function generateAnchorId(): string {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(8))).toString("hex");
}

/** Escape serialized group delimiters in untrusted body text at the serialization boundary. */
export function neutralizeObservationGroupDelimiters(content: string): string {
  return content.replace(/<(\/?)observation-group/gi, "&lt;$1observation-group");
}

export type ObservationGroupSourceIdentity =
  | { kind: "base"; sourceChunkIds: string[] }
  | { kind: "explicit"; sourceChunkIds: string[] }
  | { kind: "unavailable" };

/**
 * Shared fail-closed lineage rule for reflection and grant resolution.
 * Only a genuine historical/base chunk group (no kind attribute and no sources
 * attribute) may use its own id as its source chunk id. Reflected groups and
 * unknown kinds require explicit sources; missing or unknown kinds are unavailable.
 */
export function observationGroupSourceIdentity(
  group: ObservationGroup,
): ObservationGroupSourceIdentity {
  if (group.kind !== undefined && group.kind !== "reflection") {
    return { kind: "unavailable" };
  }
  if (group.sourceChunks !== undefined) {
    return { kind: "explicit", sourceChunkIds: [...group.sourceChunks] };
  }
  if (group.kind === undefined) {
    return { kind: "base", sourceChunkIds: [group.id] };
  }
  return { kind: "unavailable" };
}

export function wrapInObservationGroup(
  observations: string,
  range: string,
  id = generateAnchorId(),
  sourceChunks?: readonly string[],
  kind?: string,
): string {
  const content = neutralizeObservationGroupDelimiters(observations).trim();
  const sourcesAttr = sourceChunks !== undefined ? ` sources="${sourceChunks.join(",")}"` : "";
  const kindAttr = kind ? ` kind="${kind}"` : "";
  return `<observation-group id="${id}" range="${range}"${sourcesAttr}${kindAttr}>\n${content}\n</observation-group>`;
}

export function parseObservationGroups(observations: string): ObservationGroup[] {
  if (!observations) {
    return [];
  }

  const groups: ObservationGroup[] = [];

  for (const tag of scanObservationGroupTags(observations).tags) {
    const attributes = parseObservationGroupAttributes(tag.attributeString);
    const id = attributes.id;
    const range = attributes.range;

    if (!id || !range) {
      continue;
    }

    const rawSources = attributes.sources;
    groups.push({
      id,
      range,
      kind: attributes.kind,
      content: tag.content.trim(),
      ...(rawSources !== undefined
        ? {
            sourceChunks:
              rawSources.trim() === ""
                ? []
                : rawSources.split(",").map((sourceId) => sourceId.trim()),
          }
        : {}),
    });
  }

  return groups;
}

export function stripObservationGroups(observations: string): string {
  if (!observations) {
    return observations;
  }

  return replaceObservationGroupTags(observations, (tag) => tag.content.trim())
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function getRangeSegments(range: string): string[] {
  return range
    .split(",")
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function getRangeEndpoints(segment: string): { start: string; end: string } | null {
  const parts = segment.split(":").map((part) => part.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }

  return { start: parts[0], end: parts[1] };
}

/**
 * `buildMessageRange` produces opaque UUID endpoints, so those segments cannot be ordered by value.
 * Spanning from the first start to the last end keeps reflected metadata bounded — the full segment
 * list is deliberately not preserved (#14791). Segments that are not `start:end` pairs are left as
 * they are rather than being joined into a fabricated span.
 */
function spanRangeSegments(segments: string[]): string {
  const endpoints = segments.map(getRangeEndpoints);
  if (endpoints.some((endpoint) => endpoint === null)) {
    return segments.join(",");
  }

  const first = endpoints[0]!;
  const last = endpoints.at(-1)!;
  return `${first.start}:${last.end}`;
}

export function combineObservationGroupRanges(groups: ObservationGroup[]): string {
  const segments = Array.from(new Set(groups.flatMap((group) => getRangeSegments(group.range))));
  if (segments.length === 0) {
    return "";
  }

  // Numeric endpoints are orderable, so span by value: arrival order must never produce an
  // inverted range.
  const numericEndpoints: Array<{
    start: { label: string; value: number };
    end: { label: string; value: number };
  }> = [];
  const allNumeric = segments.every((segment) => {
    const endpoints = getRangeEndpoints(segment);
    if (!endpoints || !/^\d+$/.test(endpoints.start) || !/^\d+$/.test(endpoints.end)) {
      return false;
    }

    const start = { label: endpoints.start, value: Number(endpoints.start) };
    const end = { label: endpoints.end, value: Number(endpoints.end) };
    if (!Number.isSafeInteger(start.value) || !Number.isSafeInteger(end.value)) {
      return false;
    }

    numericEndpoints.push(start.value <= end.value ? { start, end } : { start: end, end: start });
    return true;
  });

  if (!allNumeric) {
    return spanRangeSegments(segments);
  }

  const first = numericEndpoints.reduce((lowest, pair) =>
    pair.start.value < lowest.start.value ? pair : lowest,
  );
  const last = numericEndpoints.reduce((highest, pair) =>
    pair.end.value > highest.end.value ? pair : highest,
  );
  return `${first.start.label}:${last.end.label}`;
}

export function renderObservationGroupsForReflection(
  observations: string,
  options?: { includeReflectionKind?: boolean },
): string | null {
  const groups = parseObservationGroups(observations);
  if (groups.length === 0) {
    return null;
  }

  const result = replaceObservationGroupTags(observations, (tag) => {
    const attributes = parseObservationGroupAttributes(tag.attributeString);
    if (!attributes.id || !attributes.range) return tag.content.trim();
    const kind =
      options?.includeReflectionKind && attributes.kind === "reflection"
        ? "\n_kind: reflection_"
        : "";
    return `## Group \`${attributes.id}\`${kind}\n_range: \`${attributes.range}\`_\n\n${tag.content.trim()}`;
  });

  return result.replace(/\n{3,}/g, "\n\n").trim();
}

const REFLECTION_SECTION_ID_PATTERN = /^`([^`\s"<>,]+)`$/;

/** Only an exact, single backticked id is a verified group reference. */
function getReflectionSectionGroupId(sectionHeading: string): string | undefined {
  return REFLECTION_SECTION_ID_PATTERN.exec(sectionHeading.trim())?.[1];
}

export function deriveObservationGroupProvenance(
  content: string,
  groups: ObservationGroup[],
): ObservationGroup[] {
  const sections = parseReflectionObservationGroupSections(content);
  if (sections.length === 0 || groups.length === 0) {
    return [];
  }

  const groupsById = new Map<string, ObservationGroup[]>();
  for (const group of groups) {
    const existing = groupsById.get(group.id);
    if (existing) existing.push(group);
    else groupsById.set(group.id, [group]);
  }
  const sectionCounts = new Map<string, number>();
  for (const section of sections) {
    const id = getReflectionSectionGroupId(section.heading);
    if (id) sectionCounts.set(id, (sectionCounts.get(id) ?? 0) + 1);
  }

  return sections.map((section) => {
    const candidateId = getReflectionSectionGroupId(section.heading);
    const matches = candidateId ? groupsById.get(candidateId) : undefined;
    // Never map by position, a range envelope, matching body text, or an ambiguous/duplicate id.
    const sourceGroup =
      candidateId && matches?.length === 1 && sectionCounts.get(candidateId) === 1
        ? matches[0]
        : undefined;
    const reflectedContent = neutralizeObservationGroupDelimiters(section.body);
    if (!sourceGroup) {
      return {
        id: generateAnchorId(),
        range: combineObservationGroupRanges(groups),
        kind: "reflection",
        content: reflectedContent,
        sourceChunks: [],
      };
    }
    const identity = observationGroupSourceIdentity(sourceGroup);
    return {
      id: generateAnchorId(),
      range: sourceGroup.range,
      kind: "reflection",
      content: reflectedContent,
      sourceChunks: identity.kind === "unavailable" ? [] : [...identity.sourceChunkIds],
    };
  });
}

export function reconcileObservationGroupsFromReflection(
  content: string,
  sourceObservations: string,
): string | null {
  const sourceGroups = parseObservationGroups(sourceObservations);
  if (sourceGroups.length === 0) {
    return null;
  }

  const normalizedContent = content.trim();
  if (!normalizedContent) {
    return "";
  }

  const derivedGroups = deriveObservationGroupProvenance(normalizedContent, sourceGroups);
  if (derivedGroups.length > 0) {
    return derivedGroups
      .map((group) =>
        wrapInObservationGroup(
          group.content,
          group.range,
          group.id,
          group.sourceChunks,
          group.kind,
        ),
      )
      .join("\n\n");
  }

  return wrapInObservationGroup(
    neutralizeObservationGroupDelimiters(normalizedContent),
    combineObservationGroupRanges(sourceGroups),
    generateAnchorId(),
    [],
    "reflection",
  );
}
