import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { beforeEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ClaudeAuthBackend } from "./claudeAuth";
import { ClaudeClientMissing, IdleClaudeQueryTimeout } from "./claudeIdleQuery";
import { type ClaudeStoreRead, clearClaudeCredentialCache } from "./claudeQuota";
import {
  type ClaudeRenewalLine,
  ClaudeRenewalRecord,
  RENEWAL_LINES_MAX,
  refreshLineCollector,
} from "./claudeRenewalRecord";
import { resetStoreLeasesForTest } from "./claudeStoreLease";

// The approved plan's part 3 (record-claude-renewal-failures): each Claude
// renewal records how it ended in one capped local file, the client's own
// refresh lines redacted, never a token or an email.

const saved: ClaudeStoreRead = {
  state: "present",
  auth: { accessToken: "saved", expiresAt: 1000 },
  identity: {},
};

function line(n: number): ClaudeRenewalLine {
  return { at: new Date(n * 1000).toISOString(), account: `acct_${n}`, outcome: "failed", ms: n };
}

describe("the renewal record file", () => {
  it("keeps exactly the newest 200 records in written order, for every count up to 260", async () => {
    // Bounded check: after each of 260 appends the file is compared with the
    // records appended so far, cut to the newest 200 by hand.
    const record = new ClaudeRenewalRecord(join(scratchDir("infinitary-renewals-cap-"), "r.jsonl"));
    const written: ClaudeRenewalLine[] = [];
    for (let n = 1; n <= 260; n += 1) {
      await record.append(line(n));
      written.push(line(n));
      const expected = written.slice(Math.max(0, written.length - 200));
      expect(await record.read()).toEqual(expected);
    }
    expect(readFileSync(record.path, "utf8").trim().split("\n")).toHaveLength(200);
  });

  it("writes the file 0600 in a new 0700 folder, as the helper's data folder keeps its files", async () => {
    const folder = join(scratchDir("infinitary-renewals-mode-"), "logs");
    const record = new ClaudeRenewalRecord(join(folder, "claude-renewals.jsonl"));
    await record.append(line(1));
    await record.append(line(2));
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(record.path).mode & 0o777).toBe(0o600);
  });

  it("serializes appends that arrive together", async () => {
    const record = new ClaudeRenewalRecord(
      join(scratchDir("infinitary-renewals-race-"), "r.jsonl"),
    );
    await Promise.all([1, 2, 3, 4, 5].map((n) => record.append(line(n))));
    expect((await record.read()).map((each) => each.ms)).toEqual([1, 2, 3, 4, 5]);
  });
});

/** A small seeded generator (mulberry32), so every run tries the same cases. */
function seeded(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const word = (alphabet: string, min: number, max: number) =>
    Array.from({ length: min + Math.floor(next() * (max - min)) }, () => pick([...alphabet])).join(
      "",
    );
  return { next, pick, word };
}

const TOKEN_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

describe("the client's refresh lines", () => {
  it("never keep a token or an email from the client's output, over 400 seeded runs", () => {
    // Property test (seed 8807) over the shapes it draws: sk-ant oat01 and
    // ort01 tokens, bearer values, and access or refresh token fields. Each
    // case varies the refresh failure wording,
    // the token's shape and place, the email, unrelated debug lines around it
    // and where the stream is cut into chunks.
    const random = seeded(8807);
    for (let run = 0; run < 400; run += 1) {
      const secret = random.word(TOKEN_CHARS, 24, 90);
      const token = random.pick([
        `sk-ant-ort01-${secret}`,
        `sk-ant-oat01-${secret}`,
        `Bearer ${secret}`,
        `refresh_token=${secret}`,
        `"access_token": "${secret}"`,
        `Authorization: Bearer ${secret}`,
      ]);
      const email = `${random.word("abcdefghij.", 3, 12)}x@${random.word("abcdef", 3, 8)}.com`;
      const failure = random.pick([
        "oauth_refresh_account_on_hold",
        "oauth_refresh_invalid_grant",
        "oauth_refresh_request_failed",
      ]);
      const refresh = random.pick([
        `[DEBUG] OAuth refresh failed (expected): ${failure} ${token} for ${email}`,
        `[ERROR] ${failure}: ${email} ${token}`,
        `Token refresh error ${failure} (${token}) account ${email}`,
      ]);
      const text = [
        "[DEBUG] Loaded settings from flag",
        refresh,
        `[DEBUG] Unrelated line ${random.word(TOKEN_CHARS, 4, 20)}`,
        "",
      ].join(random.pick(["\n", "\r\n"]));
      const collector = refreshLineCollector();
      let at = 0;
      while (at < text.length) {
        const size = 1 + Math.floor(random.next() * 40);
        collector.write(text.slice(at, at + size));
        at += size;
      }
      const kept = collector.lines();
      const joined = kept.join("\n");
      expect(kept, `run ${run}`).toHaveLength(1);
      expect(joined, `run ${run}`).toContain(failure);
      expect(joined, `run ${run}`).not.toContain(secret);
      expect(joined, `run ${run}`).not.toContain(email);
    }
  });

  it(`keeps only the newest ${RENEWAL_LINES_MAX}`, () => {
    const collector = refreshLineCollector();
    for (let n = 1; n <= RENEWAL_LINES_MAX + 5; n += 1) collector.write(`refresh attempt ${n}\n`);
    const kept = collector.lines();
    expect(kept).toHaveLength(RENEWAL_LINES_MAX);
    expect(kept.at(-1)).toBe(`refresh attempt ${RENEWAL_LINES_MAX + 5}`);
    expect(kept[0]).toBe("refresh attempt 6");
  });

  it("drops a line too long to hold rather than keeping it in parts", () => {
    const collector = refreshLineCollector();
    // The token's second half carries no prefix the redaction knows.
    const secret = "Q".repeat(5000);
    collector.write(`OAuth refresh failed sk-ant-ort01-${secret}`);
    collector.write(`${secret} refresh tail\nOAuth refresh failed again\n`);
    expect(collector.lines()).toEqual(["OAuth refresh failed again"]);
  });
});

describe("a renewal's record", () => {
  beforeEach(() => {
    resetStoreLeasesForTest();
    clearClaudeCredentialCache();
  });
  const ref = (dir: string) => ({ providerId: CLAUDE_PROVIDER_ID, accountId: "acct_held", dir });

  function backend(
    usageRead: () => Promise<{ planWindows: boolean }>,
    read: () => ClaudeStoreRead = () => saved,
  ) {
    const dir = scratchDir("infinitary-renewal-account-");
    const path = join(scratchDir("infinitary-renewal-logs-"), "claude-renewals.jsonl");
    const claude = new ClaudeAuthBackend({
      available: () => true,
      client: async () => ({ state: "ready", executable: "stand-in", version: "2.1.335" }),
      configDir: () => dir,
      readStore: async () => read(),
      usageRead,
      renewalRecord: path,
    });
    return { claude, dir, records: () => new ClaudeRenewalRecord(path).read() };
  }

  it.each([
    [new IdleClaudeQueryTimeout("Claude did not answer its usage read in time."), "timed_out"],
    [new ClaudeClientMissing(), "no_client"],
    [new Error("Unsupported control request subtype: get_usage"), "failed"],
  ] as const)("names how the client step ended: %s", async (thrown, ended) => {
    const { claude, dir, records } = backend(async () => {
      throw thrown;
    });
    expect(await claude.renew(ref(dir), "vendor_rejected")).toEqual({ outcome: "failed" });
    const [only] = await records();
    expect(only).toMatchObject({
      account: "acct_held",
      outcome: "failed",
      step: ended,
      client: "2.1.335",
      error: thrown.message,
    });
    expect(typeof only?.ms).toBe("number");
  });

  it("records an answer that carried plan windows as unchanged, judged by the saved sign-in alone", async () => {
    const { claude, dir, records } = backend(async () => ({ planWindows: true }));
    expect(await claude.renew(ref(dir), "vendor_rejected")).toEqual({ outcome: "unchanged" });
    expect(await records()).toMatchObject([
      { outcome: "unchanged", step: "answered", planWindows: true },
    ]);
  });

  it("records a renewal that ran no client step without a step", async () => {
    const { claude, dir, records } = backend(
      async () => {
        throw new Error("never asked");
      },
      () => ({ state: "absent" }),
    );
    expect(await claude.renew(ref(dir), "vendor_rejected")).toEqual({ outcome: "no_credential" });
    const [only] = await records();
    expect(only?.outcome).toBe("no_credential");
    expect(only).not.toHaveProperty("step");
  });
});
