import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ALLOWANCE_READER_OUTPUT_LIMIT } from "@shared/allowanceReader";
import { describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ownAllowance } from "../accounts/ownAccounts";
import { ClaudeAuthBackend } from "../claude/claudeAuth";
import { claudeAvailableModels } from "../claude/claudeModels";
import { absentKeychain } from "../host";
import { appPathsFor } from "../paths";
import { AccountVault } from "../pi/accountVault";
import { runAllowanceReader } from "./allowanceReader";
import { CLAUDE_ASK_INTERVAL_MS } from "./fetchQuota";
import { startHomeQuota } from "./homeQuota";

/**
 * An allowance reader (docs/quota.md, "An allowance reader"), the
 * reader-claude-access part of the approved hub allowance plan: a command the
 * person saves for Claude Code access, run from their home folder, whose
 * printed JSON reading becomes the account's row, and which a 429 on that
 * access asks at once.
 *
 * Real parts: the runner and the shell it starts, a stand-in hub reader
 * script, the account vault, the home's allowance readings and the refusal
 * hold. Stand-ins: the hub itself (a file the script prints) and Claude
 * Code's access, which only says it is in use.
 */

// Integration (docs/test-cohorts.md): each case starts a shell and Node.
// The timeout case waits out a 1 s limit on purpose.
vi.setConfig({ testTimeout: 15_000 });

const NODE = JSON.stringify(process.execPath);

/** A reader script in a scratch folder, run with this Node, as the person's command would name one. */
function readerScript(body: string): string {
  const dir = scratchDir("allowance-reader-");
  const file = join(dir, "reader.mjs");
  writeFileSync(file, body);
  return `${NODE} ${JSON.stringify(file)}`;
}

/** The documented example reading (docs/quota.md), with its reset a day ahead. */
function hubReading(leftPercent: number, resetsAt: number, opusLeft?: number) {
  return {
    windows: [
      {
        id: "seven_day",
        left_percent: leftPercent,
        resets_at: new Date(resetsAt).toISOString(),
        window_seconds: 604_800,
      },
      ...(opusLeft === undefined
        ? []
        : [
            {
              id: "seven_day_opus",
              left_percent: opusLeft,
              resets_at: new Date(resetsAt).toISOString(),
            },
          ]),
    ],
    plan: "Team hub",
  };
}

describe("the allowance reader's runner", () => {
  it("reads the documented JSON from the person's home folder, keeping a known id's meaning", async () => {
    const resetsAt = Date.parse("2026-12-07T17:00:00Z");
    const command = readerScript(`
      if (process.cwd() !== ${JSON.stringify(homedir())}) process.exit(3);
      process.stderr.write("a hub's own chatter, discarded");
      console.log(JSON.stringify({
        windows: [
          { id: "seven_day", left_percent: 62, resets_at: "2026-12-07T17:00:00Z", window_seconds: 604800 },
          { id: "team_pool", left_percent: 15, label: "team pool", future_field: true },
        ],
        plan: "Team hub",
      }));
    `);
    const check = await runAllowanceReader(command);
    expect(check).toMatchObject({
      ok: true,
      plan: "Team hub",
      windows: [
        { id: "seven_day", label: "weekly", percentRemaining: 62, resetsAtMs: resetsAt },
        // Any other id bounds the whole account under Infinitary's own id.
        { id: "reader_1", label: "team pool", percentRemaining: 15 },
      ],
    });
  });

  it("reads a reading with no window as no window, not as zero", async () => {
    const check = await runAllowanceReader(readerScript(`console.log('{"windows":[]}')`));
    expect(check).toEqual({ ok: true, windows: [] });
  });

  it("calls a command that exits with an error, or cannot start, a failed run", async () => {
    expect(
      await runAllowanceReader(readerScript(`console.log('{"windows":[]}'); process.exit(2)`)),
    ).toEqual({ ok: false, reason: "reader_failed" });
    expect(await runAllowanceReader("infinitary-no-such-reader-command")).toEqual({
      ok: false,
      reason: "reader_failed",
    });
  });

  it("calls output in another shape unreadable, never a zero", async () => {
    for (const printed of [
      "not json",
      '{"windows":[{"id":"seven_day","left_percent":"62"}]}',
      '{"windows":[{"id":"seven_day","left_percent":120}]}',
      '{"windows":[{"id":"seven_day"}]}',
      '{"windows":[{"id":"seven_day","left_percent":5,"resets_at":"next week"}]}',
      '{"limits":[]}',
    ])
      expect(
        await runAllowanceReader(readerScript(`console.log(${JSON.stringify(printed)})`)),
      ).toEqual({ ok: false, reason: "reader_unreadable" });
  });

  it("stops a reader that prints past the output limit and calls it unreadable", async () => {
    const check = await runAllowanceReader(
      readerScript(`process.stdout.write("x".repeat(${ALLOWANCE_READER_OUTPUT_LIMIT + 1}));`),
    );
    expect(check).toEqual({ ok: false, reason: "reader_unreadable" });
  });

  it("stops the whole process group of a reader that runs past its time limit", async () => {
    const pidFile = join(scratchDir("allowance-reader-pid-"), "pid");
    const command = readerScript(`
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setInterval(() => {}, 1000);
    `);
    const started = Date.now();
    expect(await runAllowanceReader(command, { timeLimitMs: 1_000 })).toEqual({
      ok: false,
      reason: "reader_timeout",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 3_000 });
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const ACCOUNT = "acct_claude_hub";

/** A Claude account on Claude Code access, in the vault's own registry. */
function seedAccessAccount(accountsDir: string) {
  mkdirSync(accountsDir, { recursive: true });
  writeFileSync(
    join(accountsDir, "registry.json"),
    JSON.stringify({
      version: 1,
      accounts: [
        {
          id: ACCOUNT,
          providerId: "anthropic-claude",
          kind: "subscription_oauth",
          label: "Claude",
          enabled: true,
          createdAt: 1,
        },
      ],
      pins: {},
    }),
  );
}

/** The home's allowance over one Claude Code access account, with a hub whose answer the test sets. */
function home(now: () => number = Date.now) {
  const root = scratchDir("allowance-reader-home-");
  const paths = appPathsFor(root);
  seedAccessAccount(paths.accountsDir);
  const claude = new ClaudeAuthBackend({
    available: () => true,
    keychain: absentKeychain,
    configDir: () => join(root, ".claude"),
    run: async () => ({ code: 0, stdout: "{}", stderr: "" }),
  });
  const vault = AccountVault.create(paths, {
    backends: [claude],
    modelsForAccount: ({ providerId }) =>
      providerId === "anthropic-claude" ? claudeAvailableModels() : [],
  });
  const served = { read: () => undefined, retryDeferred: async () => {} } as never;
  let runs = 0;
  const allowance = ownAllowance(
    { vault, served, readAccount: async () => {} },
    {
      access: async () => ({ source: "claude-settings", digest: "hub" }),
      configDir: () => join(root, ".claude"),
      keychain: absentKeychain,
      mayAsk: true,
      reader: (command) => {
        runs += 1;
        return runAllowanceReader(command);
      },
    },
    now,
  );
  const homeQuota = startHomeQuota({
    standIns: {},
    db: freshDatabase(),
    own: { vault, served, allowance },
    auth: { catalogModels: () => [] } as never,
    broadcast: () => {},
  });
  // The hub's answer: the stand-in reader prints this file.
  const answer = join(root, "hub.json");
  const command = readerScript(
    `import { readFileSync } from "node:fs"; process.stdout.write(readFileSync(${JSON.stringify(answer)}, "utf8"));`,
  );
  const hub = (reading: unknown) => writeFileSync(answer, JSON.stringify(reading));
  const row = () =>
    homeQuota.quota.latest()?.providers.find((provider) => provider.accountId === ACCOUNT);
  return { vault, allowance, homeQuota, command, hub, row, runs: () => runs };
}

describe("an allowance reader on Claude Code access", () => {
  it("leaves access with no reader not measured, and measures it once the person saves one", async () => {
    const run = home();
    await run.homeQuota.quota.refresh("demand");
    expect(run.row()).toMatchObject({ status: "not_measured", reason: "claude_access" });
    expect(run.row()?.windows).toEqual([]);

    const resetsAt = Date.now() + 24 * 3600_000;
    run.hub(hubReading(62, resetsAt));
    run.vault.setAllowanceReader(ACCOUNT, run.command);
    const before = Date.now();
    await run.homeQuota.quota.refresh("demand");
    expect(run.row()).toMatchObject({
      status: "ok",
      plan: "Team hub",
      windows: [{ id: "seven_day", percentRemaining: 62, resetsAtMs: resetsAt }],
    });
    expect(run.row()?.measuredAt).toBeGreaterThanOrEqual(before);

    // A reading younger than the ask interval is served again, with no run.
    const runs = run.runs();
    await run.homeQuota.quota.refresh("startup");
    expect(run.runs()).toBe(runs);
  });

  it("runs the reader again on a five-minute refresh that lands just short of five minutes", async () => {
    // docs/quota.md: the reader runs every five minutes; the home's refresh
    // and a work computer's timer can tick a little before the interval.
    let clock = Date.now();
    const run = home(() => clock);
    run.hub(hubReading(62, clock + 24 * 3600_000));
    run.vault.setAllowanceReader(ACCOUNT, run.command);
    await run.homeQuota.quota.refresh("demand");
    const runs = run.runs();
    clock += CLAUDE_ASK_INTERVAL_MS - 500;
    await run.homeQuota.quota.refresh("startup");
    expect(run.runs()).toBe(runs + 1);
  });

  it("keeps the last good windows with their age when a later run fails", async () => {
    const run = home();
    const resetsAt = Date.now() + 24 * 3600_000;
    run.hub(hubReading(40, resetsAt));
    run.vault.setAllowanceReader(ACCOUNT, run.command);
    await run.homeQuota.quota.refresh("demand");
    const measuredAt = run.row()?.measuredAt;
    run.hub("not a reading");
    await run.homeQuota.quota.refresh("demand");
    expect(run.row()).toMatchObject({
      reason: "reader_unreadable",
      stale: true,
      measuredAt,
      windows: [{ id: "seven_day", percentRemaining: 40 }],
    });
  });

  it("holds the account after a 429 until the spent window's reset, and a reading with more left ends it", async () => {
    const run = home();
    const resetsAt = Date.now() + 6 * 3600_000;
    run.hub(hubReading(30, resetsAt));
    run.vault.setAllowanceReader(ACCOUNT, run.command);
    await run.homeQuota.quota.refresh("demand");
    expect(run.vault.cutOff(ACCOUNT)).toBeUndefined();

    // The hub spent the week since; a turn fails with a 429.
    run.hub(hubReading(0, resetsAt));
    await run.allowance.limitRefused(ACCOUNT, () => run.homeQuota.quota.latest());
    expect(run.vault.cutOff(ACCOUNT)).toMatchObject({ class: "no_headroom", resetsAt });

    run.hub(hubReading(25, resetsAt));
    await run.homeQuota.quota.refresh("demand");
    expect(run.vault.cutOff(ACCOUNT)).toBeUndefined();
  });

  it("holds nothing after a 429 when the reading taken after it shows room, whatever an older one said", async () => {
    const run = home();
    const resetsAt = Date.now() + 6 * 3600_000;
    // The kept reading, taken before the refusal, says spent.
    run.hub(hubReading(0, resetsAt));
    run.vault.setAllowanceReader(ACCOUNT, run.command);
    await run.homeQuota.quota.refresh("demand");
    run.hub(hubReading(55, resetsAt));
    const runs = run.runs();
    await run.allowance.limitRefused(ACCOUNT, () => run.homeQuota.quota.latest());
    expect(run.runs()).toBe(runs + 1);
    expect(run.vault.cutOff(ACCOUNT)).toBeUndefined();
  });

  it("holds nothing after a 429 when only a model's own weekly is spent, and ends a hold once the account-wide windows have room", async () => {
    // docs/quota.md: the hold follows a window that bounds the whole account;
    // the Opus weekly bounds only Opus.
    const run = home();
    const resetsAt = Date.now() + 6 * 3600_000;
    run.vault.setAllowanceReader(ACCOUNT, run.command);
    run.hub(hubReading(40, resetsAt, 0));
    await run.allowance.limitRefused(ACCOUNT, () => run.homeQuota.quota.latest());
    expect(run.vault.cutOff(ACCOUNT)).toBeUndefined();

    run.hub(hubReading(0, resetsAt, 0));
    await run.allowance.limitRefused(ACCOUNT, () => run.homeQuota.quota.latest());
    expect(run.vault.cutOff(ACCOUNT)).toMatchObject({ class: "no_headroom", resetsAt });
    run.hub(hubReading(20, resetsAt, 0));
    await run.homeQuota.quota.refresh("demand");
    expect(run.vault.cutOff(ACCOUNT)).toBeUndefined();
  });

  it("holds nothing after a 429 when the reader gives no reading", async () => {
    const run = home();
    run.hub("not a reading");
    run.vault.setAllowanceReader(ACCOUNT, run.command);
    await run.allowance.limitRefused(ACCOUNT, () => run.homeQuota.quota.latest());
    expect(run.vault.cutOff(ACCOUNT)).toBeUndefined();
  });
});
