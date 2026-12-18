/**
 * herdr sidebar todo progress.
 *
 * When opencode runs inside herdr (HERDR_ENV=1, HERDR_PANE_ID and HERDR_SOCKET_PATH set),
 * reports the latest todowrite progress through herdr's `pane.report_metadata` socket method.
 * Every failure, timeout or missing socket is ignored; hooks never await the socket.
 */
import { createConnection, type Socket } from "node:net";

export const HERDR_PROGRESS_SOURCE = "herdr-progress";
export const HERDR_PROGRESS_MAX_STEP_CHARS = 40;
const DEFAULT_TIMEOUT_MS = 500;
const REPORT_METHOD = "pane.report_metadata";

interface TodoLike {
  content: string;
  status: string;
}

export interface HerdrProgressEvent {
  type?: unknown;
  properties?: unknown;
}

export interface HerdrProgressOptions {
  env?: Record<string, string | undefined>;
  platform?: string;
  timeoutMs?: number;
  connect?: (endpoint: string) => Socket;
}

export interface TodoProgressMetadata {
  done: number;
  total: number;
  step: string;
  progress: string;
  displayAgent: string;
}

function parseTodos(args: unknown): TodoLike[] | undefined {
  if (!args || typeof args !== "object") return undefined;
  const todos = (args as { todos?: unknown }).todos;
  if (!Array.isArray(todos)) return undefined;
  const parsed: TodoLike[] = [];
  for (const item of todos) {
    if (!item || typeof item !== "object") continue;
    const raw = item as { content?: unknown; status?: unknown };
    parsed.push({
      content: typeof raw.content === "string" ? raw.content : "",
      status: typeof raw.status === "string" ? raw.status : "",
    });
  }
  if (todos.length > 0 && parsed.length === 0) return undefined;
  return parsed;
}

export function buildTodoProgressMetadata(todos: TodoLike[]): TodoProgressMetadata {
  const total = todos.length;
  const done = todos.filter((todo) => todo.status === "completed").length;
  const inProgress = todos.find((todo) => todo.status === "in_progress");
  const step = inProgress
    ? Array.from(inProgress.content).slice(0, HERDR_PROGRESS_MAX_STEP_CHARS).join("")
    : "";
  const progress = `${done}/${total}`;
  const base = `oc · ${progress}`;
  return {
    done,
    total,
    step,
    progress,
    displayAgent: step ? `${base} ${step}` : base,
  };
}

export function createHerdrProgress(options: HerdrProgressOptions = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const connect = options.connect ?? createConnection;

  let requestChain: Promise<void> = Promise.resolve();
  let requestSeq = 0;
  const childSessions = new Map<string, string>();
  let latestTodos: TodoLike[] | undefined;

  function isActive(): boolean {
    return env.HERDR_ENV === "1" && Boolean(env.HERDR_PANE_ID) && Boolean(env.HERDR_SOCKET_PATH);
  }

  function nextRequestId(): string {
    requestSeq += 1;
    return `${HERDR_PROGRESS_SOURCE}:${Date.now()}:${requestSeq}`;
  }

  function sendOnce(request: unknown, socketPath: string): Promise<void> {
    return new Promise((resolve) => {
      let socket: Socket | undefined;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        try {
          socket?.destroy();
        } catch {
          // ignore
        }
        resolve();
      };

      try {
        const endpoint = platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath;
        socket = connect(endpoint);
      } catch {
        resolve();
        return;
      }

      timer = setTimeout(finish, timeoutMs);
      timer.unref?.();

      socket.once("connect", () => {
        if (settled) return;
        try {
          socket?.write(`${JSON.stringify(request)}\n`);
        } catch {
          finish();
        }
      });
      socket.on("data", finish);
      socket.on("error", finish);
      socket.on("end", finish);
      socket.on("close", finish);
    });
  }

  function enqueue(params: Record<string, unknown>): void {
    if (!isActive()) return;
    const paneId = env.HERDR_PANE_ID;
    const socketPath = env.HERDR_SOCKET_PATH;
    if (!paneId || !socketPath) return;

    const request = {
      id: nextRequestId(),
      method: REPORT_METHOD,
      params: {
        pane_id: paneId,
        source: HERDR_PROGRESS_SOURCE,
        ...params,
      },
    };

    const next = requestChain.then(() => sendOnce(request, socketPath));
    requestChain = next.then(() => undefined, () => undefined);
  }

  function enqueueClear(): void {
    enqueue({
      tokens: { progress: null, step: null },
      clear_title: false,
      clear_display_agent: true,
      clear_state_labels: false,
    });
  }

  return {
    /** Feed `tool.execute.after` input. Fire-and-forget; never throws or awaits the socket. */
    onToolAfter(input: { tool?: unknown; args?: unknown }): void {
      try {
        if (!isActive()) return;
        if (input?.tool !== "todowrite") return;
        const todos = parseTodos(input.args);
        if (!todos) return;
        latestTodos = todos;
        if (todos.length === 0) {
          enqueueClear();
          return;
        }
        const meta = buildTodoProgressMetadata(todos);
        enqueue({
          display_agent: meta.displayAgent,
          tokens: { progress: meta.progress, step: meta.step },
          clear_title: false,
          clear_display_agent: false,
          clear_state_labels: false,
        });
      } catch {
        // never throw from a hook
      }
    },

    /** Feed opencode session `event` input. Fire-and-forget; never throws or awaits the socket. */
    onEvent(event: HerdrProgressEvent): void {
      try {
        if (!isActive()) return;
        const type = typeof event?.type === "string" ? event.type : undefined;
        const properties =
          event?.properties && typeof event.properties === "object"
            ? (event.properties as Record<string, unknown>)
            : {};
        const info =
          properties.info && typeof properties.info === "object"
            ? (properties.info as { id?: unknown; parentID?: unknown })
            : undefined;

        if (
          info &&
          typeof info.id === "string" &&
          info.id &&
          typeof info.parentID === "string" &&
          info.parentID
        ) {
          childSessions.set(info.id, info.parentID);
        }

        if (type === "session.deleted") {
          for (const candidate of [properties.sessionID, info?.id]) {
            if (typeof candidate === "string" && candidate) {
              childSessions.delete(candidate);
            }
          }
          return;
        }

        if (type !== "session.idle") return;

        const sessionID =
          typeof properties.sessionID === "string"
            ? properties.sessionID
            : typeof info?.id === "string"
              ? info.id
              : undefined;
        if (sessionID && childSessions.has(sessionID)) return;
        if (!latestTodos || latestTodos.length === 0) return;
        if (!latestTodos.every((todo) => todo.status === "completed")) return;
        enqueueClear();
      } catch {
        // never throw from a hook
      }
    },

    /** Wait for queued socket reports (used by tests; hooks never await this). */
    flush(): Promise<void> {
      return requestChain;
    },
  };
}
