import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DAY_MS = 86_400_000;

/** Remembers when a turn started, per session, so "finished" can be filtered by duration. */
export interface TurnStore {
  start(session: string, now: number): void;
  /** Ends the turn and returns its duration in ms, or undefined if no start is known. */
  end(session: string, now: number): number | undefined;
}

/** In-process store — opencode keeps the plugin alive for the whole session. */
export class MemoryTurnStore implements TurnStore {
  private starts = new Map<string, number>();

  start(session: string, now: number): void {
    this.starts.set(session, now);
  }

  end(session: string, now: number): number | undefined {
    const start = this.starts.get(session);
    this.starts.delete(session);
    return start === undefined ? undefined : now - start;
  }
}

/** File-backed store — a Claude Code hook is a new process on every event. */
export class FileTurnStore implements TurnStore {
  constructor(private readonly path: string) {}

  start(session: string, now: number): void {
    const turns = this.read();
    turns[session] = now;
    this.write(turns, now);
  }

  end(session: string, now: number): number | undefined {
    const turns = this.read();
    const start = turns[session];
    if (start === undefined) return undefined;
    delete turns[session];
    this.write(turns, now);
    return now - start;
  }

  private read(): Record<string, number> {
    if (!existsSync(this.path)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf-8")) as Record<string, unknown>;
      const turns: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw)) if (typeof v === "number") turns[k] = v;
      return turns;
    } catch {
      return {};
    }
  }

  private write(turns: Record<string, number>, now: number): void {
    for (const [k, v] of Object.entries(turns)) if (now - v > DAY_MS) delete turns[k];
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(turns));
      renameSync(tmp, this.path);
    } catch {
      // best effort
    }
  }
}
