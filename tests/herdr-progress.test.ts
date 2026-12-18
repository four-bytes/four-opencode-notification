import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildTodoProgressMetadata,
  createHerdrProgress,
  HERDR_PROGRESS_MAX_STEP_CHARS,
  HERDR_PROGRESS_SOURCE,
} from "../src/herdr-progress.js";
import FourOpencodeNotification from "../src/four-opencode-notification.js";

interface ReceivedRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

type FakeServerMode = "ok" | "hang" | "destroy";

interface FakeServer {
  socketPath: string;
  requests: ReceivedRequest[];
  connectionCount: number;
}

const ENV_KEYS = ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH"] as const;
const savedEnv: Record<string, string | undefined> = {};
const activeServers: Array<{ server: Server; sockets: Set<Socket> }> = [];
const activeDirs: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startFakeServer(mode: FakeServerMode = "ok"): Promise<FakeServer> {
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "hp-"));
  activeDirs.push(dir);
  const socketPath = join(dir, "s.sock");
  const requests: ReceivedRequest[] = [];
  const sockets = new Set<Socket>();
  let connectionCount = 0;

  const server = createServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line) as ReceivedRequest;
        requests.push(req);
        if (mode === "ok") {
          socket.write(JSON.stringify({ id: req.id, result: { type: "ok" } }) + "\n");
        } else if (mode === "destroy") {
          socket.destroy();
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  activeServers.push({ server, sockets });

  return {
    socketPath,
    requests,
    get connectionCount() {
      return connectionCount;
    },
  };
}

function setHerdrEnv(socketPath: string): void {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "pane-1";
  process.env.HERDR_SOCKET_PATH = socketPath;
}

async function waitForRequests(requests: ReceivedRequest[], count: number): Promise<void> {
  const start = Date.now();
  while (requests.length < count) {
    if (Date.now() - start > 1500) {
      throw new Error(`timed out waiting for ${count} requests, got ${requests.length}`);
    }
    await sleep(5);
  }
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const { server, sockets } of activeServers.splice(0)) {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of activeDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("herdr todo progress", () => {
  test("does nothing outside herdr (no connection attempts)", async () => {
    const fake = await startFakeServer();
    const envCases: Array<Record<string, string>> = [
      { HERDR_ENV: "0", HERDR_PANE_ID: "pane-1", HERDR_SOCKET_PATH: fake.socketPath },
      { HERDR_ENV: "1", HERDR_PANE_ID: "", HERDR_SOCKET_PATH: fake.socketPath },
      { HERDR_ENV: "1", HERDR_PANE_ID: "pane-1", HERDR_SOCKET_PATH: "" },
    ];

    for (const env of envCases) {
      for (const key of ENV_KEYS) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
      const controller = createHerdrProgress();
      controller.onToolAfter({
        tool: "todowrite",
        args: { todos: [{ content: "a", status: "completed" }] },
      });
      controller.onEvent({ type: "session.idle", properties: { sessionID: "root" } });
      await controller.flush();
    }

    await sleep(25);
    expect(fake.connectionCount).toBe(0);
    expect(fake.requests).toHaveLength(0);
  });

  test("reports root todowrite metadata with done/total and truncated in-progress step", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();
    const longStep = "Implement the sidebar progress with a label that is far longer than forty chars";
    expect(longStep.length).toBeGreaterThan(HERDR_PROGRESS_MAX_STEP_CHARS);
    const truncatedStep = longStep.slice(0, HERDR_PROGRESS_MAX_STEP_CHARS);

    controller.onToolAfter({
      tool: "todowrite",
      args: {
        todos: [
          { content: "done one", status: "completed" },
          { content: "done two", status: "completed" },
          { content: longStep, status: "in_progress" },
          { content: "later", status: "pending" },
        ],
      },
    });

    await waitForRequests(fake.requests, 1);
    await controller.flush();

    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0];
    expect(req.method).toBe("pane.report_metadata");
    expect(typeof req.id).toBe("string");
    expect(req.id.length).toBeGreaterThan(0);
    expect(req.params).toEqual({
      pane_id: "pane-1",
      source: HERDR_PROGRESS_SOURCE,
      display_agent: `oc · 2/4 ${truncatedStep}`,
      tokens: { progress: "2/4", step: truncatedStep },
      clear_title: false,
      clear_display_agent: false,
      clear_state_labels: false,
    });
  });

  test("omits trailing step when no todo is in progress and latest todowrite wins", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    controller.onToolAfter({
      tool: "todowrite",
      args: {
        todos: [
          { content: "one", status: "completed" },
          { content: "two", status: "in_progress" },
        ],
      },
    });
    controller.onToolAfter({
      tool: "todowrite",
      args: {
        todos: [
          { content: "one", status: "completed" },
          { content: "two", status: "completed" },
          { content: "three", status: "pending" },
        ],
      },
    });

    await waitForRequests(fake.requests, 2);
    await controller.flush();

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0].id).not.toBe(fake.requests[1].id);
    expect(fake.requests[1].params).toEqual({
      pane_id: "pane-1",
      source: HERDR_PROGRESS_SOURCE,
      display_agent: "oc · 2/3",
      tokens: { progress: "2/3", step: "" },
      clear_title: false,
      clear_display_agent: false,
      clear_state_labels: false,
    });
  });

  test("child session todowrite also updates and the latest list wins", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    controller.onEvent({
      type: "session.created",
      properties: { info: { id: "child-1", parentID: "root-1" } },
    });
    controller.onToolAfter({
      tool: "todowrite",
      args: { todos: [{ content: "root step", status: "in_progress" }] },
    });
    controller.onToolAfter({
      tool: "todowrite",
      args: {
        todos: [
          { content: "child done", status: "completed" },
          { content: "child step", status: "in_progress" },
        ],
      },
    });

    await waitForRequests(fake.requests, 2);
    await controller.flush();

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0].params).toEqual({
      pane_id: "pane-1",
      source: HERDR_PROGRESS_SOURCE,
      display_agent: "oc · 0/1 root step",
      tokens: { progress: "0/1", step: "root step" },
      clear_title: false,
      clear_display_agent: false,
      clear_state_labels: false,
    });
    expect(fake.requests[1].params).toEqual({
      pane_id: "pane-1",
      source: HERDR_PROGRESS_SOURCE,
      display_agent: "oc · 1/2 child step",
      tokens: { progress: "1/2", step: "child step" },
      clear_title: false,
      clear_display_agent: false,
      clear_state_labels: false,
    });
  });

  test("empty todo list clears metadata instead of showing 0/0", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    controller.onToolAfter({ tool: "todowrite", args: { todos: [] } });
    await waitForRequests(fake.requests, 1);
    await controller.flush();

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].params).toEqual({
      pane_id: "pane-1",
      source: HERDR_PROGRESS_SOURCE,
      tokens: { progress: null, step: null },
      clear_title: false,
      clear_display_agent: true,
      clear_state_labels: false,
    });
  });

  test("missing or malformed todowrite args are ignored defensively", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    controller.onToolAfter({ tool: "todowrite", args: undefined });
    controller.onToolAfter({ tool: "todowrite", args: {} });
    controller.onToolAfter({ tool: "todowrite", args: { todos: "not-an-array" } });
    controller.onToolAfter({ tool: "todowrite", args: { todos: [null, 42] } });
    controller.onToolAfter({ tool: "other", args: { todos: [{ content: "x", status: "completed" }] } });
    await controller.flush();
    await sleep(25);

    expect(fake.requests).toHaveLength(0);
  });

  test("truncates in-progress step by code points without splitting surrogate pairs", () => {
    const emoji = "🎉";
    const content = "a".repeat(39) + emoji + "z";
    const expectedStep = "a".repeat(39) + emoji;
    const meta = buildTodoProgressMetadata([{ content, status: "in_progress" }]);

    expect(Array.from(meta.step)).toHaveLength(HERDR_PROGRESS_MAX_STEP_CHARS);
    expect(Array.from(meta.step).at(-1)).toBe(emoji);
    expect(meta.step).toBe(expectedStep);
    expect(meta.step.length).toBe(41);
    expect(meta.step).not.toContain("\uFFFD");
    expect(meta.displayAgent).toBe(`oc · 0/1 ${expectedStep}`);
    expect(meta.progress).toBe("0/1");
  });

  test("root session.idle with all todos completed sends the exact clear request", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    controller.onToolAfter({
      tool: "todowrite",
      args: {
        todos: [
          { content: "a", status: "completed" },
          { content: "b", status: "completed" },
        ],
      },
    });
    await waitForRequests(fake.requests, 1);
    await controller.flush();

    controller.onEvent({ type: "session.idle", properties: { sessionID: "root-1" } });
    await waitForRequests(fake.requests, 2);
    await controller.flush();

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].method).toBe("pane.report_metadata");
    expect(fake.requests[1].params).toEqual({
      pane_id: "pane-1",
      source: HERDR_PROGRESS_SOURCE,
      tokens: { progress: null, step: null },
      clear_title: false,
      clear_display_agent: true,
      clear_state_labels: false,
    });
  });

  test("root session.idle with an incomplete todo does not clear", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    controller.onToolAfter({
      tool: "todowrite",
      args: {
        todos: [
          { content: "a", status: "completed" },
          { content: "b", status: "pending" },
        ],
      },
    });
    await waitForRequests(fake.requests, 1);
    controller.onEvent({ type: "session.idle", properties: { sessionID: "root-1" } });
    await controller.flush();
    await sleep(25);

    expect(fake.requests).toHaveLength(1);
  });

  test("child session.idle with all todos completed does not clear", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    controller.onEvent({
      type: "session.created",
      properties: { info: { id: "child-1", parentID: "root-1" } },
    });
    controller.onToolAfter({
      tool: "todowrite",
      args: {
        todos: [
          { content: "a", status: "completed" },
          { content: "b", status: "completed" },
        ],
      },
    });
    await waitForRequests(fake.requests, 1);
    controller.onEvent({ type: "session.idle", properties: { sessionID: "child-1" } });
    await controller.flush();
    await sleep(25);

    expect(fake.requests).toHaveLength(1);
  });

  test("session.deleted removes a child session so its later idle can clear", async () => {
    const fake = await startFakeServer();
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    controller.onEvent({
      type: "session.created",
      properties: { info: { id: "child-1", parentID: "root-1" } },
    });
    controller.onEvent({
      type: "session.created",
      properties: { info: { id: "child-2", parentID: "root-1" } },
    });
    controller.onToolAfter({
      tool: "todowrite",
      args: {
        todos: [
          { content: "a", status: "completed" },
          { content: "b", status: "completed" },
        ],
      },
    });
    await waitForRequests(fake.requests, 1);
    await controller.flush();

    controller.onEvent({ type: "session.deleted", properties: { sessionID: "child-1" } });
    controller.onEvent({ type: "session.deleted", properties: { info: { id: "child-2" } } });
    controller.onEvent({ type: "session.idle", properties: { sessionID: "child-1" } });
    controller.onEvent({ type: "session.idle", properties: { sessionID: "child-2" } });
    await waitForRequests(fake.requests, 3);
    await controller.flush();

    expect(fake.requests).toHaveLength(3);
    const expectedClear = {
      pane_id: "pane-1",
      source: HERDR_PROGRESS_SOURCE,
      tokens: { progress: null, step: null },
      clear_title: false,
      clear_display_agent: true,
      clear_state_labels: false,
    };
    expect(fake.requests[1].params).toEqual(expectedClear);
    expect(fake.requests[2].params).toEqual(expectedClear);
  });

  test("server that accepts but never responds times out without blocking the hook", async () => {
    const fake = await startFakeServer("hang");
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    const hookStart = performance.now();
    controller.onToolAfter({
      tool: "todowrite",
      args: { todos: [{ content: "a", status: "in_progress" }] },
    });
    const hookElapsed = performance.now() - hookStart;
    expect(hookElapsed).toBeLessThan(600);

    await waitForRequests(fake.requests, 1);
    const flushStart = performance.now();
    await controller.flush();
    const flushElapsed = performance.now() - flushStart;
    expect(flushElapsed).toBeLessThan(900);
  });

  test("missing socket path never rejects or hangs", async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "hp-missing-"));
    activeDirs.push(dir);
    setHerdrEnv(join(dir, "does-not-exist.sock"));
    const controller = createHerdrProgress();

    const start = performance.now();
    controller.onToolAfter({
      tool: "todowrite",
      args: { todos: [{ content: "a", status: "in_progress" }] },
    });
    await controller.flush();
    expect(performance.now() - start).toBeLessThan(600);
  });

  test("server closing the connection never rejects or hangs", async () => {
    const fake = await startFakeServer("destroy");
    setHerdrEnv(fake.socketPath);
    const controller = createHerdrProgress();

    const start = performance.now();
    controller.onToolAfter({
      tool: "todowrite",
      args: { todos: [{ content: "a", status: "in_progress" }] },
    });
    await controller.flush();
    expect(performance.now() - start).toBeLessThan(600);
  });

  test("a connection that never connects times out and lets flush settle", async () => {
    setHerdrEnv("/tmp/herdr-never-connects.sock");
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy() {
        this.destroyed = true;
      },
    });
    let connectCalls = 0;
    const controller = createHerdrProgress({
      connect: () => {
        connectCalls += 1;
        return fakeSocket as unknown as Socket;
      },
      timeoutMs: 50,
    });

    const start = performance.now();
    controller.onToolAfter({
      tool: "todowrite",
      args: { todos: [{ content: "a", status: "in_progress" }] },
    });
    await controller.flush();
    const elapsed = performance.now() - start;

    expect(connectCalls).toBe(1);
    expect(fakeSocket.destroyed).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(20);
    expect(elapsed).toBeLessThan(600);
  });

  test("plugin hook resolves quickly while the socket server hangs", async () => {
    const fake = await startFakeServer("hang");
    setHerdrEnv(fake.socketPath);
    const plugin = await FourOpencodeNotification({
      directory: process.cwd(),
    } as unknown as Parameters<typeof FourOpencodeNotification>[0]);

    const start = performance.now();
    await plugin["tool.execute.after"]?.(
      {
        tool: "todowrite",
        sessionID: "root-1",
        callID: "call-1",
        args: { todos: [{ content: "a", status: "in_progress" }] },
      },
      { title: "", output: "", metadata: {} },
    );
    expect(performance.now() - start).toBeLessThan(600);

    await waitForRequests(fake.requests, 1);
  });
});
