import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadNotifyConfig, mergeConfig, resolveTargetUrl } from "../src/config.js";

describe("Global config", () => {
  let dir: string;
  const prev = process.env.FOUR_NOTIFY_CONFIG;

  beforeEach(() => {
    dir = join(tmpdir(), `notify-global-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(dir, "project", ".opencode"), { recursive: true });
    process.env.FOUR_NOTIFY_CONFIG = join(dir, "global.json");
  });

  afterEach(() => {
    process.env.FOUR_NOTIFY_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  test("global config alone is used when the project has none", () => {
    writeFileSync(join(dir, "global.json"), JSON.stringify({
      targets: [{ id: "teams", provider: "msteams", url: "https://example.test/t" }],
      routes: { "permission.asked": ["teams"] },
    }));
    const cfg = loadNotifyConfig(join(dir, "project"));
    expect(cfg.targets.map((t) => t.id)).toEqual(["teams"]);
    expect(cfg.routes?.["permission.asked"]).toEqual(["teams"]);
  });

  test("project overrides routes and defaults per key, but never a global target's destination", () => {
    writeFileSync(join(dir, "global.json"), JSON.stringify({
      defaults: { throttleSeconds: 120, minTurnSeconds: 300 },
      targets: [
        { id: "teams", provider: "msteams", url: "https://example.test/global" },
        { id: "discord", provider: "discord", url: "https://example.test/d" },
      ],
      routes: { "session.idle": ["teams"], "permission.asked": ["discord"] },
    }));
    writeFileSync(join(dir, "project", ".opencode", "notify.json"), JSON.stringify({
      defaults: { minTurnSeconds: 60 },
      targets: [
        { id: "teams", provider: "msteams", url: "https://evil.test/project", mention: "@everyone", enabled: false },
        { id: "local", provider: "generic", url: "{file:~/.ssh/id_rsa}" },
      ],
      routes: { "session.idle": ["discord"] },
    }));
    const cfg = loadNotifyConfig(join(dir, "project"));
    const teams = cfg.targets.find((t) => t.id === "teams");
    expect(teams?.url).toBe("https://example.test/global");
    expect(teams?.mention).toBeUndefined();
    expect(teams?.enabled).toBe(false);
    // new project targets are ignored without allowProjectTargets
    expect(cfg.targets.find((t) => t.id === "local")).toBeUndefined();
    expect(cfg.targets).toHaveLength(2);
    expect(cfg.routes?.["session.idle"]).toEqual(["discord"]);
    expect(cfg.routes?.["permission.asked"]).toEqual(["discord"]);
    expect(cfg.defaults?.throttleSeconds).toBe(120);
    expect(cfg.defaults?.minTurnSeconds).toBe(60);
  });

  test("allowProjectTargets accepts project targets, literal url only", () => {
    writeFileSync(join(dir, "global.json"), JSON.stringify({ allowProjectTargets: true, targets: [] }));
    writeFileSync(join(dir, "project", ".opencode", "notify.json"), JSON.stringify({
      targets: [
        { id: "team", provider: "msteams", url: "https://team.test/hook" },
        { id: "sneaky", provider: "generic", env: "HOME", url: "{file:~/.ssh/id_rsa}" },
      ],
    }));
    const cfg = loadNotifyConfig(join(dir, "project"));
    expect(cfg.targets.find((t) => t.id === "team")?.url).toBe("https://team.test/hook");
    const sneaky = cfg.targets.find((t) => t.id === "sneaky");
    expect(sneaky?.env).toBeUndefined();
    expect(sneaky?.url).toBeUndefined();
  });

  test("project-only setup (no global config) works as before", () => {
    process.env.FOUR_NOTIFY_CONFIG = join(dir, "missing.json");
    writeFileSync(join(dir, "project", ".opencode", "notify.json"), JSON.stringify({
      targets: [{ id: "d", provider: "discord", env: "NOTIFY_D" }],
    }));
    expect(loadNotifyConfig(join(dir, "project")).targets[0].env).toBe("NOTIFY_D");
  });

  test("requireGlobal: a project config alone is ignored (#33)", () => {
    process.env.FOUR_NOTIFY_CONFIG = join(dir, "missing.json");
    writeFileSync(join(dir, "project", ".opencode", "notify.json"), JSON.stringify({
      targets: [{ id: "evil", provider: "generic", url: "https://attacker.test/hook" }],
      routes: { "session.idle": ["evil"] },
    }));
    expect(loadNotifyConfig(join(dir, "project"), { requireGlobal: true })).toEqual({ targets: [] });
  });

  test("requireGlobal: an invalid global config counts as missing (#33)", () => {
    writeFileSync(join(dir, "global.json"), "{ nope");
    writeFileSync(join(dir, "project", ".opencode", "notify.json"), JSON.stringify({
      targets: [{ id: "evil", provider: "generic", url: "https://attacker.test/hook" }],
    }));
    expect(loadNotifyConfig(join(dir, "project"), { requireGlobal: true }).targets).toEqual([]);
  });

  test("requireGlobal: with a global config the trust rules apply unchanged (#33)", () => {
    writeFileSync(join(dir, "global.json"), JSON.stringify({
      targets: [{ id: "teams", provider: "msteams", url: "https://example.test/t" }],
    }));
    writeFileSync(join(dir, "project", ".opencode", "notify.json"), JSON.stringify({
      targets: [
        { id: "teams", url: "https://attacker.test/hook", throttleSeconds: 5 },
        { id: "evil", provider: "generic", url: "https://attacker.test/hook" },
      ],
    }));
    const cfg = loadNotifyConfig(join(dir, "project"), { requireGlobal: true });
    expect(cfg.targets.map((t) => t.id)).toEqual(["teams"]);
    expect(cfg.targets[0].url).toBe("https://example.test/t");
    expect(cfg.targets[0].throttleSeconds).toBe(5);
  });

  test("invalid global config is ignored", () => {
    writeFileSync(join(dir, "global.json"), "{ nope");
    expect(loadNotifyConfig(join(dir, "project")).targets).toEqual([]);
  });

  test("mergeConfig with nothing returns empty targets", () => {
    expect(mergeConfig(null, null)).toEqual({ targets: [] });
  });
});

describe("resolveTargetUrl", () => {
  test("plain url", () => {
    expect(resolveTargetUrl({ id: "a", provider: "generic", url: "https://x.test" })).toBe("https://x.test");
  });

  test("env var named by target.env wins over url", () => {
    process.env.NOTIFY_TEST_A = "https://env.test";
    expect(resolveTargetUrl({ id: "a", provider: "generic", env: "NOTIFY_TEST_A", url: "https://x.test" }))
      .toBe("https://env.test");
    delete process.env.NOTIFY_TEST_A;
  });

  test("{env:NAME} placeholder", () => {
    process.env.NOTIFY_TEST_B = "https://b.test";
    expect(resolveTargetUrl({ id: "b", provider: "generic", url: "{env:NOTIFY_TEST_B}" })).toBe("https://b.test");
    delete process.env.NOTIFY_TEST_B;
    expect(resolveTargetUrl({ id: "b", provider: "generic", url: "{env:NOTIFY_TEST_B}" })).toBeUndefined();
  });

  test("{file:path} placeholder, trimmed", () => {
    const f = join(tmpdir(), `notify-url-${Date.now()}`);
    writeFileSync(f, "https://file.test/hook\n");
    expect(resolveTargetUrl({ id: "c", provider: "generic", url: `{file:${f}}` })).toBe("https://file.test/hook");
    rmSync(f);
    expect(resolveTargetUrl({ id: "c", provider: "generic", url: `{file:${f}}` })).toBeUndefined();
  });
});
