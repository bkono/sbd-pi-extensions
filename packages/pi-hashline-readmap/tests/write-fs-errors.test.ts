import { afterEach, describe, expect, it, vi } from "vitest";
import type { WriteToolOptions } from "../src/write.js";

async function getWriteTool(
  fsOverrides?: Partial<typeof import("node:fs")>,
  options?: WriteToolOptions,
  queueRegistrationError?: NodeJS.ErrnoException,
) {
  vi.resetModules();
  if (fsOverrides) {
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return { ...actual, ...fsOverrides };
    });
  } else {
    vi.doUnmock("node:fs");
  }
  if (queueRegistrationError) {
    vi.doMock("@earendil-works/pi-coding-agent", async () => {
      const actual = await vi.importActual<any>("@earendil-works/pi-coding-agent");
      return {
        ...actual,
        withFileMutationQueue: vi.fn(async () => {
          throw queueRegistrationError;
        }),
      };
    });
  } else {
    vi.doUnmock("@earendil-works/pi-coding-agent");
  }

  const { registerWriteTool } = await import("../src/write.js");
  let captured: any = null;
  registerWriteTool(
    {
      registerTool(def: any) {
        captured = def;
      },
    } as any,
    options,
  );
  if (!captured) throw new Error("write tool was not registered");
  return captured;
}

function text(result: any): string {
  return result.content?.find((c: any) => c.type === "text")?.text ?? "";
}

function fsErr(code: string, msg: string): NodeJS.ErrnoException {
  const e: any = new Error(msg);
  e.code = code;
  return e;
}

describe("write fs-error mapping", () => {
  afterEach(() => {
    vi.doUnmock("node:fs");
    vi.doUnmock("@earendil-works/pi-coding-agent");
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("EACCES on writeFile -> 'Permission denied — cannot write: <path>'", async () => {
    const tool = await getWriteTool({
      mkdirSync: (() => undefined) as any,
      writeFileSync: (() => {
        throw fsErr("EACCES", "EACCES: permission denied, open '/virtual/locked.txt'");
      }) as any,
    });
    const result = await tool.execute(
      "tc",
      { path: "/virtual/locked.txt", content: "hi" },
      new AbortController().signal,
      undefined,
      { cwd: process.cwd() },
    );
    expect(result.isError).toBe(true);
    expect(result.details?.ptcValue?.error?.code).toBe("permission-denied");
  });

  it("EPERM on writeFile -> same permission-denied mapping", async () => {
    const tool = await getWriteTool({
      mkdirSync: (() => undefined) as any,
      writeFileSync: (() => {
        throw fsErr("EPERM", "EPERM: operation not permitted");
      }) as any,
    });
    const result = await tool.execute(
      "tc",
      { path: "/virtual/locked2.txt", content: "hi" },
      new AbortController().signal,
      undefined,
      { cwd: process.cwd() },
    );
    expect(result.isError).toBe(true);
    expect(result.details?.ptcValue?.error?.code).toBe("permission-denied");
  });

  it("EACCES from Pi queue registration -> same permission-denied envelope without running callback", async () => {
    const targetPath = "/virtual/denied/locked.txt";
    const mkdirSync = vi.fn();
    const writeFileSync = vi.fn();
    const tool = await getWriteTool(
      { mkdirSync: mkdirSync as any, writeFileSync: writeFileSync as any },
      undefined,
      fsErr("EACCES", `EACCES: permission denied, realpath '${targetPath}'`),
    );
    const result = await tool.execute(
      "tc",
      { path: targetPath, content: "hi" },
      new AbortController().signal,
      undefined,
      { cwd: "/" },
    );

    expect(mkdirSync).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(`Permission denied — cannot write: ${targetPath}`);
    expect(result.details).toMatchObject({
      warnings: [],
      ptcValue: {
        tool: "write",
        path: targetPath,
        lines: [],
        warnings: [],
        ok: false,
        error: {
          code: "permission-denied",
          message: `Permission denied — cannot write: ${targetPath}`,
        },
      },
    });
    expect(result.details?.ptcValue?.error?.details).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)(
    "EACCES from Pi's real realpath on an inaccessible temp directory -> same envelope",
    async () => {
      const { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const root = mkdtempSync(join(tmpdir(), "write-registration-denied-"));
      const deniedDir = join(root, "denied");
      const targetPath = join(deniedDir, "locked.txt");
      mkdirSync(deniedDir);
      chmodSync(deniedDir, 0o000);
      try {
        const tool = await getWriteTool();
        const result = await tool.execute(
          "tc",
          { path: targetPath, content: "hi" },
          new AbortController().signal,
          undefined,
          { cwd: root },
        );

        expect(result.isError).toBe(true);
        expect(text(result)).toBe(`Permission denied — cannot write: ${targetPath}`);
        expect(result.details?.ptcValue?.error?.code).toBe("permission-denied");
        expect(existsSync(targetPath)).toBe(false);
      } finally {
        chmodSync(deniedDir, 0o700);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("does not map unrelated callback errors as registration permission failures", async () => {
    const callbackError = fsErr("EACCES", "callback failed");
    const tool = await getWriteTool(
      {
        mkdirSync: (() => undefined) as any,
        writeFileSync: (() => undefined) as any,
      },
      {
        onFileAnchored: () => {
          throw callbackError;
        },
      },
    );

    await expect(
      tool.execute(
        "tc",
        { path: "/virtual/callback-error.txt", content: "hi" },
        new AbortController().signal,
        undefined,
        { cwd: "/" },
      ),
    ).rejects.toBe(callbackError);
  });

  it("EISDIR on writeFile -> 'Path is a directory — cannot overwrite: <path>'", async () => {
    const tool = await getWriteTool({
      mkdirSync: (() => undefined) as any,
      writeFileSync: (() => {
        throw fsErr("EISDIR", "EISDIR: illegal operation on a directory");
      }) as any,
    });
    const result = await tool.execute(
      "tc",
      { path: "/tmp/somedir", content: "hi" },
      new AbortController().signal,
      undefined,
      { cwd: process.cwd() },
    );
    expect(result.isError).toBe(true);
    expect(result.details?.ptcValue?.error?.code).toBe("path-is-directory");
  });

  it("ENOENT on mkdirSync -> 'Cannot create parent directories for <path>: <reason>'", async () => {
    const tool = await getWriteTool({
      mkdirSync: (() => {
        throw fsErr("ENOENT", "ENOENT: parent does not exist");
      }) as any,
    });
    const result = await tool.execute(
      "tc",
      { path: "/no/such/parent/file.txt", content: "hi" },
      new AbortController().signal,
      undefined,
      { cwd: process.cwd() },
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("ENOENT: parent does not exist");
    expect(result.details?.ptcValue?.error?.code).toBe("fs-error");
  });

  it("ENOSPC on writeFile -> 'No space left on device — cannot write: <path>'", async () => {
    const tool = await getWriteTool({
      mkdirSync: (() => undefined) as any,
      writeFileSync: (() => {
        throw fsErr("ENOSPC", "ENOSPC: no space left");
      }) as any,
    });
    const result = await tool.execute(
      "tc",
      { path: "/tmp/full.txt", content: "hi" },
      new AbortController().signal,
      undefined,
      { cwd: process.cwd() },
    );
    expect(result.isError).toBe(true);
    expect(result.details?.ptcValue?.error?.code).toBe("fs-error");
  });

  it("EROFS on writeFile -> 'Read-only filesystem — cannot write: <path>'", async () => {
    const tool = await getWriteTool({
      mkdirSync: (() => undefined) as any,
      writeFileSync: (() => {
        throw fsErr("EROFS", "EROFS: read-only file system");
      }) as any,
    });
    const result = await tool.execute(
      "tc",
      { path: "/readonly/file.txt", content: "hi" },
      new AbortController().signal,
      undefined,
      { cwd: process.cwd() },
    );
    expect(result.isError).toBe(true);
    expect(result.details?.ptcValue?.error?.code).toBe("fs-error");
  });

  it("regression: successful write still returns hashlined output", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "write-ok-"));
    try {
      const tool = await getWriteTool();
      const result = await tool.execute(
        "tc",
        { path: join(dir, "ok.txt"), content: "hello\nworld" },
        new AbortController().signal,
        undefined,
        { cwd: process.cwd() },
      );
      expect(result.isError).toBeFalsy();
      expect(text(result)).toMatch(/^Created .*ok\.txt \(2 lines\)\./);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
