/// <reference types="vitest" />

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ExecResult = Promise<{ stdout: string; stderr: string }>;

const execMock = vi.fn((command: string): ExecResult => Promise.resolve({ stdout: "", stderr: "" }));

vi.mock("child_process", () => {
  const exec = (command: string, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    execMock(command)
      .then(({ stdout, stderr }) => callback(null, stdout, stderr))
      .catch((error: Error) => callback(error, "", ""));
    return null;
  };
  const customPromisify = Symbol.for("nodejs.util.promisify.custom");
  (exec as any)[customPromisify] = (command: string) => execMock(command);
  return { exec };
});

let dir: string;

function readRecords(session: string): any[] {
  const file = path.join(dir, `${session}.log`);
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tmux-mcp-cmdlog-test-"));
  process.env.TMUX_MCP_LOG_DIR = dir;
});

afterEach(() => {
  process.env.TMUX_MCP_LOG_DIR = "off";
  fs.rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
  vi.restoreAllMocks();
  execMock.mockReset();
});

/** Mock tmux: session lookup answers `sessionName`, capture-pane answers `pane`. */
function mockTmux(sessionName: string, pane: () => string) {
  execMock.mockImplementation(async (command: string) => {
    if (command.includes("display-message")) return { stdout: sessionName, stderr: "" };
    if (command.includes("capture-pane")) return { stdout: pane(), stderr: "" };
    return { stdout: "", stderr: "" };
  });
}

describe("command log records", () => {
  it("writes a start record while running and a finish record on success", async () => {
    let pane = "prompt>";
    mockTmux("worker-1", () => pane);
    const tmux = await import("../src/tmux.js");
    const log = await import("../src/commandlog.js");

    const id = await tmux.executeCommand("%0", "ls");
    await log.flushCommandLog();
    let records = readRecords("worker-1");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "start", id, session: "worker-1", pane: "%0", cmd: "ls" });
    expect(records[0].end).toBeUndefined();

    pane = ["prompt>", "TMUX_MCP_START_1", "ls", "a", "b", "TMUX_MCP_DONE_0_1"].join("\n");
    const status = await tmux.waitForCompletion(id, 1000, 1);
    expect(status?.status).toBe("completed");
    await tmux.checkCommandStatus(id); // a second check must not log a second finish
    await log.flushCommandLog();

    records = readRecords("worker-1");
    expect(records.map(r => r.event)).toEqual(["start", "finish"]);
    expect(records[1]).toMatchObject({ id, status: "completed", exit: 0, cmd: "ls", tail: ["a", "b"] });
    expect(records[1].start).toBe(records[0].start);
    expect(Date.parse(records[1].end)).toBeGreaterThanOrEqual(Date.parse(records[1].start));
  });

  it("records a non-zero exit status as an error", async () => {
    let pane = "";
    mockTmux("worker-1", () => pane);
    const tmux = await import("../src/tmux.js");
    const log = await import("../src/commandlog.js");

    const id = await tmux.executeCommand("%0", "false");
    pane = ["TMUX_MCP_START_1", "boom", "TMUX_MCP_DONE_7_1"].join("\n");
    await tmux.waitForCompletion(id, 1000, 1);
    await log.flushCommandLog();

    const finish = readRecords("worker-1").find(r => r.event === "finish");
    expect(finish).toMatchObject({ status: "error", exit: 7, tail: ["boom"] });
  });

  it("keeps only the last lines of output and clips long lines and commands", async () => {
    const log = await import("../src/commandlog.js");
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    lines.push("x".repeat(5000), "", "   ");
    const tail = log.tailLines(lines);
    expect(tail).toHaveLength(log.MAX_TAIL_LINES);
    expect(tail.slice(0, 4)).toEqual(["line 16", "line 17", "line 18", "line 19"]);
    expect(tail[4].length).toBeLessThan(600);
    expect(tail[4].startsWith("xxx")).toBe(true);
    expect(tail[4]).toContain("[+");

    const cmd = log.clipCommand("y".repeat(10000));
    expect(cmd.length).toBeLessThan(log.MAX_COMMAND_CHARS + 50);
  });

  it("sanitizes session names for the file system", async () => {
    mockTmux("../../etc/pass wd:1", () => "");
    const tmux = await import("../src/tmux.js");
    const log = await import("../src/commandlog.js");

    await tmux.executeCommand("%0", "ls");
    await log.flushCommandLog();

    expect(log.sanitizeSessionName("../../etc/pass wd:1")).toBe("__.._etc_pass_wd_1");
    const files = fs.readdirSync(dir);
    expect(files).toEqual([path.basename(log.logFilePath(dir, "../../etc/pass wd:1"))]);
    expect(files[0]).toMatch(/^__\.\._etc_pass_wd_1-[0-9a-f]{8}\.log$/);
    // sessions that sanitize to the same name still get distinct files; clean names stay as they are
    expect(log.logFilePath(dir, "a/b")).not.toBe(log.logFilePath(dir, "a_b"));
    expect(path.basename(log.logFilePath(dir, "a_b"))).toBe("a_b.log");
    expect(log.sanitizeSessionName("")).toBe("unnamed");
    expect(log.sanitizeSessionName("..")).toBe("_");
    // the record keeps the real session name
    expect(readRecords(files[0].replace(/\.log$/, ""))[0].session).toBe("../../etc/pass wd:1");
  });

  it("falls back to an unknown session when the session lookup fails", async () => {
    execMock.mockImplementation(async (command: string) => {
      if (command.includes("display-message")) throw new Error("no server");
      return { stdout: "", stderr: "" };
    });
    const tmux = await import("../src/tmux.js");
    const log = await import("../src/commandlog.js");
    await tmux.executeCommand("%0", "ls");
    await log.flushCommandLog();
    expect(readRecords("unknown")[0]).toMatchObject({ event: "start", cmd: "ls" });
  });

  it("does not log keystroke-only commands (noEnter)", async () => {
    mockTmux("worker-1", () => "");
    const tmux = await import("../src/tmux.js");
    const log = await import("../src/commandlog.js");
    await tmux.executeCommand("%0", "Escape", true, true);
    await log.flushCommandLog();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("command log directory and failure handling", () => {
  it("rotates the file at the size limit and keeps a bounded number of files", async () => {
    const log = await import("../src/commandlog.js");
    const big = "z".repeat(200 * 1024);
    for (let i = 0; i < 40; i++) {
      log.appendRecord(dir, "s", { n: i, big });
    }
    const files = fs.readdirSync(dir).sort();
    expect(files).toEqual(["s.log", "s.log.1", "s.log.2", "s.log.3"]);
    for (const f of files) {
      expect(fs.statSync(path.join(dir, f)).size).toBeLessThanOrEqual(log.MAX_LOG_BYTES);
    }
    // newest record is in the live file, older ones in higher suffixes
    const last = fs.readFileSync(path.join(dir, "s.log"), "utf8").trim().split("\n").pop()!;
    expect(JSON.parse(last).n).toBe(39);
    const oldest = JSON.parse(fs.readFileSync(path.join(dir, "s.log.3"), "utf8").trim().split("\n")[0]).n;
    const newer = JSON.parse(fs.readFileSync(path.join(dir, "s.log.1"), "utf8").trim().split("\n")[0]).n;
    expect(oldest).toBeLessThan(newer);
  });

  it("creates the directory with mode 0700 and files with mode 0600", async () => {
    const log = await import("../src/commandlog.js");
    const nested = path.join(dir, "a", "b");
    log.appendRecord(nested, "s", { ok: true });
    expect(fs.statSync(nested).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(nested, "s.log")).mode & 0o777).toBe(0o600);
  });

  it.each(["off", "OFF", ""])("is disabled when TMUX_MCP_LOG_DIR is %j", async (value) => {
    process.env.TMUX_MCP_LOG_DIR = value;
    mockTmux("worker-1", () => "");
    const tmux = await import("../src/tmux.js");
    const log = await import("../src/commandlog.js");
    expect(log.resolveLogDir()).toBeNull();
    const id = await tmux.executeCommand("%0", "ls");
    expect(tmux.getCommand(id)?.commandLog).toBeNull();
    await log.flushCommandLog();
    expect(fs.readdirSync(dir)).toEqual([]);
    // no extra tmux call was made for the session lookup
    expect(execMock.mock.calls.some(args => String(args[0]).includes("display-message"))).toBe(false);
  });

  it("defaults to a per-user directory under the OS temp dir", async () => {
    const log = await import("../src/commandlog.js");
    const resolved = log.resolveLogDir({ USER: "someone" });
    expect(resolved).not.toBeNull();
    expect(resolved!.startsWith(os.tmpdir())).toBe(true);
    expect(path.basename(resolved!)).toBe("command-logs");
    expect(path.basename(path.dirname(resolved!))).toMatch(/^tmux-mcp-/);
    expect(log.resolveLogDir({ TMUX_MCP_LOG_DIR: "/somewhere/else" })).toBe("/somewhere/else");
  });

  it("does not throw or fail the command when the directory is unwritable", async () => {
    // A regular file where the directory should be makes mkdir fail for any user, root included.
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "x");
    process.env.TMUX_MCP_LOG_DIR = path.join(blocker, "logs");
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdout = vi.spyOn(process.stdout, "write");

    const log = await import("../src/commandlog.js");
    expect(() => log.appendRecord(path.join(blocker, "logs"), "s", { a: 1 })).not.toThrow();

    let pane = "";
    mockTmux("worker-1", () => pane);
    const tmux = await import("../src/tmux.js");
    const id = await tmux.executeCommand("%0", "ls");
    pane = ["TMUX_MCP_START_1", "TMUX_MCP_DONE_0_1"].join("\n");
    const status = await tmux.waitForCompletion(id, 1000, 1);
    await log.flushCommandLog();

    expect(status?.status).toBe("completed");
    expect(stderr).toHaveBeenCalledTimes(1); // reported once, not per write
    expect(stdout).not.toHaveBeenCalled();
  });
});
