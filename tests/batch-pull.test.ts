import { cpSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readCheckFiles, readMainPush, sortBatchPull } from "../scripts/batch.mjs";
import {
  confirmPlan,
  failedTestFiles,
  failures,
  groupConfirms,
  groupFailure,
  laterPlan,
} from "../scripts/batch-failures.mjs";
import {
  BATCH_BRANCH,
  BATCH_PULL_CHECKS,
  BATCH_PULL_CONFIRM,
  BATCH_PULL_GROUP_CONFIRM,
  BATCH_PULL_RUN,
  batchPullTree,
  batchRunCheckFiles,
  windowsOnlyCheckFiles,
} from "../scripts/batch-pull.mjs";
import { verifyBatchEvidence } from "../scripts/main-alpha-proof.mjs";
import { runJobNames, type Scenario } from "./helpers/ciJobNames";
import {
  githubScript,
  hookedClient,
  loadYamlFile,
  root,
  workflowString,
  workflowValue,
} from "./helpers/releaseWorkflows";
import { scratchDir } from "./helpers/scratchDirs";

// INF-3759's approved plan, pieces 2 and 3 (the captain: "Approve and build",
// "all seven answers as proposed"): a pull request whose branch starts with
// infinitary-batch/ and comes from this repository itself runs the swept
// batch and ends in the job that names the tree, and main's sort and the
// alpha's proof accept that run, reusing it only when the batch changed no
// file its own check is made of (docs/testing.md, "A batch pull request").
// What the batch's checks run is held in tests/batch.test.ts.
// The readings are the rehearsal batch pull request's own: its number, its
// branch, its version and tree, the main version it left main at and its run.
const REPOSITORY = "infinitary-labs/infinitary";
const repo = { owner: "infinitary-labs", repo: "infinitary" };
const rehearsal = {
  number: 1547,
  branch: "infinitary-batch/rehearsal",
  head: "12838aded2b76867210c8e5b58cbdc45c69794c8",
  tree: "51fe1f7d6b371abdc587474670e53ee77a356b1c",
  base: "b011e1b54cbf6f2c59bf2fd7d73fe4033ddf4d93",
  run: 43_114_604_084,
};

type Job = {
  if?: string;
  name?: string;
  uses?: string;
  needs?: string | string[];
  with?: Record<string, unknown>;
  steps?: {
    id?: string;
    name?: string;
    if?: string;
    uses?: string;
    run?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
  }[];
};
const workflow = (file: string) =>
  loadYamlFile(`.github/workflows/${file}`) as {
    on: Record<string, { inputs?: Record<string, unknown>; branches?: string[] } | null>;
    jobs: Record<string, Job>;
  };

const pullRequest = (branch: string, from = REPOSITORY, base = "main") => ({
  event_name: "pull_request",
  head_ref: branch,
  base_ref: base,
  repository: REPOSITORY,
  event: {
    pull_request: { head: { sha: rehearsal.head, repo: { full_name: from } } },
    repository: { default_branch: "main" },
  },
});

const read = { result: "success", outputs: { tree: rehearsal.tree, base: rehearsal.base } };
const passedRun: Scenario = {
  github: pullRequest(rehearsal.branch),
  needs: {
    batch: read,
    sweep: { result: "success" },
    "critical-path": { result: "success" },
    startup: { result: "success" },
    notes: { result: "success" },
    "linux-tests": { result: "success" },
    failures: { result: "skipped" },
    "confirm-later": { result: "skipped" },
    "windows-paths": { result: "success", outputs: { windows: "false" } },
    windows: { result: "skipped" },
    "mac-retry": { result: "skipped" },
  },
};
const FAILED_JOB =
  "Merge batch · Desktop checks / Merge batch · Integration tests (Linux; group 2/2)";
const FAILED_FILE = "src/core/freeze/freezeRecorder.integration.test.ts";
const FAILED_LOG = `2026-11-07T19:12:44.0000000Z  FAIL  |integration| ${FAILED_FILE} > writes the record\n`;
/**
 * A batch whose sweep failed in one Linux test group, whose own confirm took
 * it and passed, and where no other job failed.
 */
const confirmedRun: Scenario = {
  github: pullRequest(rehearsal.branch),
  needs: {
    batch: read,
    sweep: { result: "failure" },
    "critical-path": { result: "success" },
    startup: { result: "success" },
    notes: { result: "success" },
    "linux-tests": { result: "failure" },
    failures: {
      result: "success",
      outputs: { left: "nothing", jobs: "", files: "", grouped: "passed" },
    },
    "confirm-later": { result: "skipped" },
    "windows-paths": { result: "success", outputs: { windows: "false" } },
    windows: { result: "skipped" },
    "mac-retry": { result: "skipped" },
  },
};
const groupConfirmOf = (job: string) =>
  `${BATCH_PULL_CHECKS}${BATCH_PULL_GROUP_CONFIRM}${job.slice(job.lastIndexOf(" · ") + " · ".length)}`;

const PASSED = `${BATCH_PULL_CHECKS}Merge batch · Batch passed (tree ${rehearsal.tree}; base ${rehearsal.base})`;
const jobsOf = (scenario: Scenario, failed: string[] = []) =>
  runJobNames("batch-pull-request.yml", scenario).map((name, index) => ({
    id: index + 1,
    name,
    run_id: rehearsal.run,
    run_attempt: 1,
    head_sha: rehearsal.head,
    status: "completed",
    conclusion: failed.includes(name) ? "failure" : "success",
  }));
/** A sort's verdict without its reason, which the tests of the reason read whole. */
const verdictOf = <T extends { reason: string }>({ reason: _reason, ...verdict }: T) => verdict;
const run = (conclusion: string) => ({
  id: rehearsal.run,
  run_attempt: 1,
  path: BATCH_PULL_RUN,
  event: "pull_request",
  head_branch: rehearsal.branch,
  head_sha: rehearsal.head,
  status: "completed",
  conclusion,
  head_repository: { full_name: REPOSITORY },
  repository: { full_name: REPOSITORY },
  html_url: `https://github.com/${REPOSITORY}/actions/runs/${rehearsal.run}`,
});

describe("batch-pull-request.yml", () => {
  const file = workflow("batch-pull-request.yml");
  const starts = (github: ReturnType<typeof pullRequest>) =>
    workflowValue(String(file.jobs.checks?.if), { github });

  it("starts the swept batch only for a batch branch of this repository itself", () => {
    expect(BATCH_PULL_RUN).toBe(".github/workflows/batch-pull-request.yml");
    expect(rehearsal.branch.startsWith(BATCH_BRANCH)).toBe(true);
    expect(Object.keys(file.on)).toEqual(["pull_request"]);
    expect(starts(pullRequest(rehearsal.branch))).toBe(true);
    // A fork's branch of that name never reaches this project's own Mac.
    expect(starts(pullRequest(rehearsal.branch, "someone/infinitary"))).toBe(false);
    // Every other pull request starts the file and skips its one job.
    expect(starts(pullRequest("fm/task-573def9c"))).toBe(false);
    expect(starts(pullRequest("batch/infinitary-batch/x"))).toBe(false);
    // A batch is checked against main, which its last job names.
    expect(starts(pullRequest(rehearsal.branch, REPOSITORY, "release"))).toBe(false);
    expect(
      runJobNames("batch-pull-request.yml", { github: pullRequest("fm/task-573def9c") }),
    ).toEqual([]);
  });

  // The captain's pick on INF-3759, "the pushed branch": a change's check is
  // the run the push of its own branch started, so a batch pull request,
  // whose changes each ran that check already, runs the batch's checks alone.
  it("leaves the change's own check to each change's pushed branch", () => {
    const ci = workflow("ci.yml");
    // The change's check is jobs side by side (INF-5577's review, with the
    // browser tests of INF-7808's velocity review), which start or skip
    // together.
    const change = (github: Record<string, unknown>) => {
      const starts = ["code-checks", "reached-tests", "browser-tests", "build"].map((id) =>
        workflowValue(String(ci.jobs[id]?.if), { github, inputs: {} }),
      );
      expect(new Set(starts).size, JSON.stringify(github)).toBe(1);
      return starts[0];
    };
    // Every pull request runs the batch's checks or the change's check. A
    // fork's pull request never starts the batch's checks; it runs the
    // change's check on GitHub's own machines (docs/public-ci.md, "Outside
    // contributors"), as release-workflows-pr-checks.test.ts holds.
    for (const pull of [
      pullRequest(rehearsal.branch),
      pullRequest(rehearsal.branch, "someone/infinitary"),
      pullRequest("fm/task-573def9c"),
      pullRequest("batch/infinitary-batch/x"),
      pullRequest(rehearsal.branch, REPOSITORY, "release"),
    ])
      expect(
        change(pull),
        `${pull.head_ref} from ${pull.event.pull_request.head.repo.full_name}`,
      ).toBe(!starts(pull));
    expect(change(pullRequest(rehearsal.branch))).toBe(false);
    // A task's branch starts the change's check at each push, named by the
    // naming runbook's words or fm/task-<id> from before. The push of
    // the batch's own branch starts nothing, so the batch's checks are the
    // one run its pull request started.
    const pushStarts = (branch: string) =>
      ci.on.push!.branches!.some((pattern) => posix.matchesGlob(branch, pattern));
    expect(pushStarts("fm/task-573def9c")).toBe(true);
    expect(pushStarts("inf/branch-names-runbook-573d")).toBe(true);
    expect(pushStarts(rehearsal.branch)).toBe(false);
    // The captain's naming choice from the velocity review: a check-only
    // branch uses tmp/ and does not start the task branch check on push.
    expect(pushStarts("tmp/check-windows-overlay")).toBe(false);
    expect(pushStarts("main")).toBe(false);
    expect(
      change({ event_name: "push", ref: "refs/heads/fm/task-573def9c", repository: REPOSITORY }),
    ).toBe(true);
  });

  it("checks the pull request's own version, which a later push replaces", () => {
    const checks = file.jobs.checks!;
    expect(checks.uses).toBe("./.github/workflows/batch-checks.yml");
    const github = pullRequest(rehearsal.branch);
    expect(workflowString(String(checks.with?.head), { github })).toBe(rehearsal.head);
    const { concurrency } = file as unknown as {
      concurrency: { group: string; "cancel-in-progress": boolean };
    };
    expect(concurrency["cancel-in-progress"]).toBe(true);
    expect(
      workflowString(concurrency.group, { github: { ref: `refs/pull/${rehearsal.number}/merge` } }),
    ).toBe(`batch-refs/pull/${rehearsal.number}/merge`);
  });
});

describe("batch-checks.yml", () => {
  const checks = workflow("batch-checks.yml");
  const verify = workflow("verify.yml");
  const inputs = { trigger: "Merge batch", head: rehearsal.head };

  it("runs every check on the batch's own version", () => {
    for (const id of ["sweep", "critical-path", "startup"]) {
      const call = checks.jobs[id]!.with!;
      expect(workflowString(String(call.ref), { inputs }), id).toBe(rehearsal.head);
      expect(workflowString(String(call.trigger), { inputs }), id).toBe("Merge batch");
    }
    // Each confirm runs the failed files on that version too: the later
    // one, and each test group's own in the sweep, on the version the
    // batch passes the sweep.
    const ref = workflowString(String(checks.jobs.sweep!.with!.ref), { inputs });
    for (const [job, contexts] of [
      [checks.jobs["confirm-later"]!, { inputs }],
      [
        verify.jobs["linux-tests-confirm"]!,
        { inputs: { ref }, github: { ref: "refs/heads/main" } },
      ],
    ] as const) {
      const checkouts = (job.steps ?? []).filter((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      expect(checkouts.length).toBeGreaterThan(0);
      for (const step of checkouts)
        expect(workflowString(String(step.with?.ref), contexts)).toBe(rehearsal.head);
    }
  });

  it("confirms on the platform whose job failed once the checks ended", () => {
    const platforms = (jobs: string) =>
      workflowValue(
        String(
          (checks.jobs["confirm-later"] as { strategy: { matrix: { platform: string } } }).strategy
            .matrix.platform,
        ),
        { needs: { failures: { outputs: { jobs } } } },
      );
    expect(platforms(FAILED_JOB)).toEqual(["linux"]);
    for (const lane of [
      "Native tests, replay and package (Mac)",
      "Desktop journeys (Mac; group 2/2)",
      "Parallel journeys (Mac; group 3/4)",
    ]) {
      const mac = `Merge batch · Desktop checks / Merge batch · ${lane}`;
      expect(platforms(mac), lane).toEqual(["mac"]);
      expect(platforms(`${mac}\n${FAILED_JOB}`), lane).toEqual(["linux", "mac"]);
    }
  });

  it("names the tree in its last job once every check passed, or once every failed job's files passed their confirm", () => {
    const last = checks.jobs.passed!;
    const ends = (needs: Scenario["needs"], cancelled = false) =>
      workflowValue(
        String(last.if),
        { needs },
        { success: true, failure: false, always: true, cancelled },
      );
    expect(ends(passedRun.needs)).toBe(true);
    expect(ends(confirmedRun.needs)).toBe(true);
    const outputs = (left: string, grouped = "passed") => ({
      result: "success",
      outputs: { left, jobs: left === "confirm" ? "later" : "", files: "", grouped },
    });
    // Another job failed too, and the later confirm passed on it.
    expect(
      ends({
        ...confirmedRun.needs,
        failures: outputs("confirm"),
        "confirm-later": { result: "success" },
      }),
    ).toBe(true);
    // A test group's failed confirm, a later failure left unconfirmed or
    // no confirm answers, a failures job that could not read the run, and
    // a cancelled run name no tree.
    expect(ends({ ...confirmedRun.needs, failures: outputs("nothing", "failed") })).toBe(false);
    for (const later of ["failure", "skipped"])
      expect(
        ends({
          ...confirmedRun.needs,
          failures: outputs("confirm"),
          "confirm-later": { result: later },
        }),
      ).toBe(false);
    expect(ends({ ...confirmedRun.needs, failures: outputs("unanswerable") })).toBe(false);
    expect(ends({ ...confirmedRun.needs, failures: { result: "failure", outputs: {} } })).toBe(
      false,
    );
    expect(ends(passedRun.needs, true)).toBe(false);
    // INF-4243's pick: a batch that reaches the Windows installer passes only
    // with its Windows check, which no confirm of test files stands in for.
    const windows = { result: "success", outputs: { windows: "true" } };
    expect(
      ends({ ...passedRun.needs, "windows-paths": windows, windows: { result: "success" } }),
    ).toBe(true);
    expect(
      ends({ ...passedRun.needs, "windows-paths": windows, windows: { result: "failure" } }),
    ).toBe(false);
    expect(
      ends({ ...confirmedRun.needs, "windows-paths": windows, windows: { result: "failure" } }),
    ).toBe(false);
    // A held batch's repair skips the release notes check on its own branch
    // (ci.yml), so the batch passes only with its own notes job, which no
    // confirm of test files stands in for.
    for (const needs of [passedRun.needs, confirmedRun.needs])
      for (const result of ["failure", "skipped", "cancelled"])
        expect(ends({ ...needs, notes: { result } }), result).toBe(false);
    expect(runJobNames("batch-pull-request.yml", passedRun).at(-1)).toBe(PASSED);
    expect(runJobNames("batch-pull-request.yml", confirmedRun)).toEqual(
      expect.arrayContaining([
        groupConfirmOf(FAILED_JOB),
        `${BATCH_PULL_CHECKS}Merge batch · Read the failures`,
        PASSED,
      ]),
    );
    const reads = (needs: Scenario["needs"]) =>
      workflowValue(String(checks.jobs.failures!.if), { needs });
    expect(reads(passedRun.needs)).toBe(false);
    expect(reads(confirmedRun.needs)).toBe(true);
  });

  // INF-4382, without a job that waits beside the checks: each Linux test
  // group's confirm starts in the sweep once the test groups ended with a
  // failure, while the journeys and the Mac lanes run on, and only the
  // swept batch asks for it.
  it("confirms each Linux test group beside the checks once the test groups ended, and cancels nothing", () => {
    expect(Object.keys(checks.jobs)).not.toContain("first-failure");
    expect(checks.jobs.sweep!.with!.confirm).toBe(true);
    const own = verify.jobs["linux-tests-confirm"]! as Job & {
      strategy: { matrix: { group: string[] } };
    };
    expect(own.needs).toBe("linux-tests");
    const confirms = (confirm: boolean | null, result: string, cancelled = false) =>
      workflowValue(
        String(own.if),
        { inputs: { confirm }, needs: { "linux-tests": { result } } },
        { success: true, failure: false, always: true, cancelled },
      );
    expect(confirms(true, "failure")).toBe(true);
    expect(confirms(true, "success")).toBe(false);
    expect(confirms(true, "failure", true)).toBe(false);
    // Main's check and a release's call verify.yml without it.
    expect(confirms(false, "failure")).toBe(false);
    expect(Boolean(confirms(null, "failure"))).toBe(false);
    // One confirm for each test group, by the name linux-tests gives it.
    const groupNames = runJobNames("batch-pull-request.yml", confirmedRun)
      .filter((name) => / \(Linux(; group \d+\/\d+)?\)$/.test(name))
      .filter((name) =>
        /^Merge batch · Batch checks \/ Merge batch · Desktop checks \/ Merge batch · (Unit|Integration|Environment|Browser) /.test(
          name,
        ),
      );
    expect(groupNames).toHaveLength(8);
    expect(own.strategy.matrix.group.map((group) => groupConfirmOf(` · ${group}`))).toEqual(
      groupNames.map(groupConfirmOf),
    );
    for (const id of ["sweep", "critical-path", "startup"])
      expect(checks.jobs[id]!.needs, id).toBe("batch");
    const readsFailures = new Set(checks.jobs.failures?.needs);
    expect(readsFailures.has("mac-retry")).toBe(true);
    expect(readsFailures.has("sweep")).toBe(true);
    expect(readsFailures.has("critical-path")).toBe(true);
    expect(readsFailures.has("startup")).toBe(true);
    const later = (left: string) =>
      workflowValue(String(checks.jobs["confirm-later"]!.if), {
        needs: { failures: { outputs: { left } } },
      });
    expect(["confirm", "nothing", "unanswerable", ""].map(later)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    // Each confirm runs the same rounds, keeping a failed round's evidence under a name of its own.
    for (const job of [checks.jobs["confirm-later"]!, own])
      expect(job.steps!.at(-1)!.uses).toBe(
        "./Application Support/firstmate/.github/actions/batch-confirm",
      );
  });
});

describe("a failed batch pull request's confirm plan", () => {
  const failed = `${BATCH_PULL_CHECKS}${FAILED_JOB}`;

  it("runs each failed job's failed files again, and nothing when a failed job named none", () => {
    expect(confirmPlan([{ name: failed, files: [FAILED_FILE] }])).toEqual({
      jobs: FAILED_JOB,
      files: FAILED_FILE,
    });
    expect(confirmPlan([])).toBe(null);
    // A job that failed for something no rerun of a test answers.
    expect(
      confirmPlan([
        { name: failed, files: [FAILED_FILE] },
        {
          name: `${BATCH_PULL_CHECKS}Merge batch · Linux startup / Merge batch · Automatic startup checks (Linux)`,
          files: [],
        },
      ]),
    ).toBe(null);
  });

  // Each log is a failed job's own closing lines: Vitest's FAIL line,
  // Playwright's list under its "N failed" line, and the line Vitest prints
  // for an unhandled error, which fails a run whose every test passed and
  // prints no FAIL line, colors and all.
  it("reads the failed test files from a job's log as each runner names them", () => {
    expect(failedTestFiles(FAILED_LOG)).toEqual([FAILED_FILE]);
    expect(
      failedTestFiles(
        "2026-11-07T19:20:01.0000000Z   1 failed\n2026-11-07T19:20:01.0000000Z     [application] › knowledge-references.spec.ts:41:3 › opens a saved reference\n",
      ),
    ).toEqual(["knowledge-references.spec.ts"]);
    expect(
      failedTestFiles(
        [
          "2026-11-08T08:05:33.8316852Z  \u001b[32m✓\u001b[39m \u001b[30m\u001b[45m integration \u001b[49m\u001b[39m tests/replay-gate-catches-lint.test.ts \u001b[2m(\u001b[22m\u001b[2m1 test\u001b[22m\u001b[2m)\u001b[22m\u001b[33m 5615\u001b[2mms\u001b[22m\u001b[39m",
          "2026-11-08T08:05:48.8700969Z Vitest caught 1 unhandled error during the test run.",
          '2026-11-08T08:05:48.8766094Z \u001b[31mThis error originated in "\u001b[1mtests/phone-scene-projection.test.ts\u001b[22m" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.\u001b[39m',
          "2026-11-08T08:05:48.9690171Z ##[error]Process completed with exit code 1.",
        ].join("\n"),
      ),
    ).toEqual(["tests/phone-scene-projection.test.ts"]);
    // The files go to the confirm as one list separated by spaces, so a path
    // with a space is named nowhere rather than split, and an unhandled
    // error Vitest ties to no test file names none.
    expect(
      failedTestFiles(
        '2026-11-08T08:05:48.8766094Z This error originated in "tests/my file.test.ts" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.\n',
      ),
    ).toEqual([]);
    expect(
      failedTestFiles(
        "2026-11-08T08:05:48.8700969Z Vitest caught 1 unhandled error during the test run.\n2026-11-08T08:05:48.8764393Z Error: setup failed\n",
      ),
    ).toEqual([]);
  });

  it("leaves to the later confirm only the jobs no test group's confirm took", () => {
    const later = `${BATCH_PULL_CHECKS}Merge batch · Desktop checks / Merge batch · Desktop journeys (Mac)`;
    const files = ["tests/e2e/knowledge-references.spec.ts"];
    expect(laterPlan([{ name: failed, files: [FAILED_FILE] }], [FAILED_JOB])).toEqual({
      left: "nothing",
    });
    expect(
      laterPlan(
        [
          { name: failed, files: [FAILED_FILE] },
          { name: later, files },
        ],
        [FAILED_JOB],
      ),
    ).toEqual({ left: "confirm", jobs: later.slice(BATCH_PULL_CHECKS.length), files: files[0] });
    // Nothing confirmed beside the groups: every failed job is the later confirm's.
    expect(laterPlan([{ name: failed, files: [FAILED_FILE] }], [])).toEqual({
      left: "confirm",
      jobs: FAILED_JOB,
      files: FAILED_FILE,
    });
    // A later job named no test file, or no failed job could be read.
    expect(laterPlan([{ name: later, files: [] }], [FAILED_JOB])).toEqual({ left: "unanswerable" });
    expect(laterPlan([], [])).toEqual({ left: "unanswerable" });
  });

  it("reads the run's failed jobs and their logs, leaving the confirms' own jobs out", async () => {
    const jobs = jobsOf(confirmedRun, [failed]);
    const confirm = jobs.find((job) => job.name === groupConfirmOf(FAILED_JOB))!;
    confirm.conclusion = "failure";
    const asked: number[] = [];
    const outputs = new Map<string, string>();
    const github = {
      rest: {
        actions: {
          listJobsForWorkflowRun: "jobs",
          downloadJobLogsForWorkflowRun: async ({ job_id }: { job_id: number }) => {
            asked.push(job_id);
            return { data: FAILED_LOG };
          },
        },
      },
      paginate: async (_method: string, parameters: { run_id: number }) => {
        expect(parameters.run_id).toBe(rehearsal.run);
        return jobs;
      },
    };
    const read = () =>
      failures({
        github,
        context: { repo, runId: rehearsal.run },
        core: {
          notice: () => {},
          setOutput: (name: string, value: string) => outputs.set(name, value),
        },
      });
    await read();
    expect(asked).toEqual([jobs.find((job) => job.name === failed)!.id]);
    // The group's confirm took its failed job, and failed.
    expect(Object.fromEntries(outputs)).toEqual({
      left: "nothing",
      jobs: "",
      files: "",
      grouped: "failed",
    });
    confirm.conclusion = "success";
    await read();
    expect(Object.fromEntries(outputs)).toEqual({
      left: "nothing",
      jobs: "",
      files: "",
      grouped: "passed",
    });
    // A group whose confirm never ran leaves its failed job to the later confirm.
    confirm.conclusion = "skipped";
    await read();
    expect(Object.fromEntries(outputs)).toEqual({
      left: "confirm",
      jobs: FAILED_JOB,
      files: FAILED_FILE,
      grouped: "passed",
    });
  });
});

const playwrightLog = (file: string) =>
  `2026-11-15T02:26:50.0000000Z   1 failed\n2026-11-15T02:26:50.0000000Z     [desktop] › ${file}:12:3 › the journey\n`;
const githubOf = (
  jobs: { id: number; name: string }[],
  logs: Record<string, string | null>,
  asked: string[] = [],
) => ({
  rest: {
    actions: {
      listJobsForWorkflowRun: "jobs",
      downloadJobLogsForWorkflowRun: async ({ job_id }: { job_id: number }) => {
        const name = jobs.find((job) => job.id === job_id)!.name;
        asked.push(name);
        const log = logs[name];
        if (log === null || log === undefined) throw new Error("Not Found");
        return { data: log };
      },
    },
  },
  paginate: async () => jobs,
});
async function outputsOf(script: (core: unknown) => Promise<void>) {
  const outputs = new Map<string, string>();
  await script({
    notice: () => {},
    setOutput: (name: string, value: string) => outputs.set(name, value),
  });
  return Object.fromEntries(outputs);
}

describe("a Linux test group's own confirm", () => {
  const failed = `${BATCH_PULL_CHECKS}${FAILED_JOB}`;
  const group = FAILED_JOB.slice(FAILED_JOB.lastIndexOf(" · ") + " · ".length);
  const mac = `${BATCH_PULL_CHECKS}Merge batch · Desktop checks / Merge batch · Desktop journeys (Mac)`;

  it("reads only its own group's failed job's log, and confirms the files it names", async () => {
    const jobs = jobsOf(confirmedRun, [failed, mac]);
    const asked: string[] = [];
    const github = githubOf(
      jobs,
      { [failed]: FAILED_LOG, [mac]: playwrightLog("now-collapse.spec.ts") },
      asked,
    );
    const context = { repo, runId: rehearsal.run };
    expect(await outputsOf((core) => groupFailure({ github, context, core, group }))).toEqual({
      found: "confirm",
      files: FAILED_FILE,
    });
    expect(asked).toEqual([failed]);
    // Another group, which did not fail, confirms nothing and reads no log.
    expect(
      await outputsOf((core) =>
        groupFailure({ github, context, core, group: "Unit tests (Linux; group 1/3)" }),
      ),
    ).toEqual({ found: "none", files: "" });
    expect(asked).toEqual([failed]);
    // Its log named no test file, or GitHub could not give it.
    for (const log of [
      "2026-11-08T08:05:48.9690171Z ##[error]Process completed with exit code 1.\n",
      null,
    ])
      expect(
        await outputsOf((core) =>
          groupFailure({ github: githubOf(jobs, { [failed]: log }), context, core, group }),
        ),
      ).toEqual({ found: "unanswerable", files: "" });
  });

  it("leaves every failed job outside the test groups to the later confirm", () => {
    const jobs = jobsOf(confirmedRun, [failed, mac]);
    const failedJobs = [
      { name: failed, files: [FAILED_FILE] },
      { name: mac, files: ["now-collapse.spec.ts"] },
    ];
    const { confirmed, grouped } = groupConfirms(failedJobs, jobs);
    expect({ confirmed, grouped }).toEqual({ confirmed: [FAILED_JOB], grouped: "passed" });
    expect(laterPlan(failedJobs, confirmed)).toEqual({
      left: "confirm",
      jobs: mac.slice(BATCH_PULL_CHECKS.length),
      files: "now-collapse.spec.ts",
    });
  });
});

// Batch run 47241410907: GitHub answered a test group's confirm's read of
// the run's jobs 502 after about ten seconds, and the step, which sent each
// read once, failed the confirm of a group whose tests had passed. Each step
// that runs the failure reader is run here as GitHub runs it, from only the
// files its own checkout writes.
describe("the failure reader's steps when GitHub does not answer", () => {
  const failed = `${BATCH_PULL_CHECKS}${FAILED_JOB}`;
  const group = FAILED_JOB.slice(FAILED_JOB.lastIndexOf(" · ") + " · ".length);
  const jobsUrl = `https://api.github.com/repos/${REPOSITORY}/actions/runs/${rehearsal.run}/jobs?per_page=100`;
  /** Octokit's RequestError as github-script printed it in that run. */
  const answer = (status: number, url: string) =>
    Object.assign(new Error(status === 502 ? "Server Error" : "Not Found"), {
      name: "HttpError",
      status,
      request: { method: "GET", url },
    });
  const steps = [
    {
      name: "verify.yml's linux-tests-confirm",
      job: workflow("verify.yml").jobs["linux-tests-confirm"]!,
      env: { GROUP: group },
      confirmed: "success",
      outputs: { found: "confirm", files: FAILED_FILE },
    },
    {
      name: "batch-checks.yml's failures",
      job: workflow("batch-checks.yml").jobs.failures!,
      env: { REPLACED: "[]" },
      // The group's own confirm never ran, so this step leaves the file to the later confirm.
      confirmed: "skipped",
      outputs: { left: "confirm", jobs: FAILED_JOB, files: FAILED_FILE, grouped: "passed" },
    },
  ];

  /** The step's job's first checkout, as GitHub writes it: only the files it names. */
  const checkedOut = (job: Job) => {
    const checkout = job.steps!.find((step) => step.uses?.startsWith("actions/checkout@"))!;
    expect(checkout.with?.["sparse-checkout-cone-mode"]).toBe(false);
    const workspace = scratchDir("batch-failures-workspace-");
    for (const file of String(checkout.with?.["sparse-checkout"]).trim().split("\n")) {
      mkdirSync(dirname(join(workspace, file)), { recursive: true });
      cpSync(join(root, file), join(workspace, file));
    }
    return workspace;
  };

  /** Runs the step's script on fake timers until it ends, with GitHub's answers in `errors` first. */
  async function readStep(step: (typeof steps)[number], errors: { jobs: Error[]; log: Error[] }) {
    const jobs = jobsOf(confirmedRun, [failed]);
    jobs.find((job) => job.name === groupConfirmOf(FAILED_JOB))!.conclusion = step.confirmed;
    const asked: string[] = [];
    const lines: string[] = [];
    const outputs = new Map<string, string>();
    const github = hookedClient({
      rest: {
        actions: {
          listJobsForWorkflowRun: "jobs",
          downloadJobLogsForWorkflowRun: async ({ job_id }: { job_id: number }) => {
            asked.push(
              job_id === jobs.find((job) => job.name === failed)!.id ? "log" : "other log",
            );
            const error = errors.log.shift();
            if (error) throw error;
            return { data: FAILED_LOG };
          },
        },
      },
      paginate: async () => {
        asked.push("jobs");
        const error = errors.jobs.shift();
        if (error) throw error;
        return jobs;
      },
    });
    const script = step.job.steps!.find((each) => each.id === "read")!.with!.script as string;
    let failure: unknown;
    vi.useFakeTimers();
    try {
      let ended = false;
      const ran = githubScript(script, ["github", "context", "core", "process", "require"])(
        github,
        { repo, runId: rehearsal.run },
        {
          notice: () => {},
          info: (line: string) => lines.push(line),
          setOutput: (name: string, value: string) => outputs.set(name, value),
        },
        { env: { GITHUB_WORKSPACE: checkedOut(step.job), ...step.env } },
        createRequire(import.meta.url),
      ).then(
        () => {
          ended = true;
        },
        (error: unknown) => {
          ended = true;
          failure = error;
        },
      );
      // Each tick also lets the step's imports of its checked-out scripts load.
      for (let tick = 0; tick < 100 && !ended; tick++) await vi.advanceTimersByTimeAsync(5_000);
      await ran;
    } finally {
      vi.useRealTimers();
    }
    return { asked, lines, outputs: Object.fromEntries(outputs), failure };
  }

  it("asks again after a server error for the run's jobs or a failed job's log", async () => {
    const logUrl = `https://api.github.com/repos/${REPOSITORY}/actions/jobs/1/logs`;
    for (const step of steps) {
      const read = await readStep(step, {
        jobs: [answer(502, jobsUrl)],
        log: [answer(502, logUrl)],
      });
      expect(read.failure, step.name).toBeUndefined();
      expect(read.outputs, step.name).toEqual(step.outputs);
      expect(read.asked.slice(0, 4), step.name).toEqual(["jobs", "jobs", "log", "log"]);
      expect(read.lines, step.name).toEqual([
        `GitHub gave HTTP 502 for GET ${jobsUrl} after 0s; it is not answering, so the read is tried again in 30s.`,
        `GitHub gave HTTP 502 for GET ${logUrl} after 0s; it is not answering, so the read is tried again in 30s.`,
      ]);
    }
  });

  it("still fails at once on an answer about the run, such as a 404", async () => {
    for (const step of steps) {
      const read = await readStep(step, { jobs: [answer(404, jobsUrl)], log: [] });
      expect(read.failure, step.name).toMatchObject({ status: 404 });
      expect(read.asked, step.name).toEqual(["jobs"]);
      expect(read.lines, step.name).toEqual([]);
    }
  });
});

// Batch #135 held on a Mac journey and the Windows installer check, and its
// failures job read the Windows check's log too, which names its test file
// as Windows prints it, so it found no file and the Mac journey's confirm
// never ran (INF-7101). The failures job reads the jobs of the checks it
// waits for, the sweep, the critical path and the startup fixtures
// (docs/testing.md, "The swept batch"); the Windows installer check and the
// release notes check pass on their own, which no confirm of test files
// stands in for (INF-4243's pick).
describe("the failures job beside the Windows installer check", () => {
  const mac = `${BATCH_PULL_CHECKS}Merge batch · Desktop checks / Merge batch · Desktop journeys (Mac; group 1/2)`;
  const installed = `${BATCH_PULL_CHECKS}Merge batch · Windows installer / Merge batch · Install and run the Windows app (fresh Windows 11)`;
  const notes = `${BATCH_PULL_CHECKS}Merge batch · Release notes and phone contract flag`;
  // Each failed job's closing lines in batch #135's run.
  const logs = {
    [mac]: [
      "2026-11-27T18:40:37.7079070Z   1 failed",
      "2026-11-27T18:40:37.7079470Z     [desktop] › tests/e2e/one-computer-one-row.spec.ts:38:1 › a Mac joined twice keeps one row, and a Mac on the list twice folds into the row that runs its work while its window stays ",
      "2026-11-27T18:40:37.7079780Z   201 passed (17.4m)",
    ].join("\n"),
    [installed]: [
      "2026-11-27T18:41:13.2200682Z   1 failed\r",
      "2026-11-27T18:41:13.2201330Z     tests\\windows\\installed-windows.spec.ts:294:1 › the Windows installer installs for this person, offers Git, starts the command through Task Scheduler, runs a crew turn, runs a home's work and removes cleanly \r",
      "2026-11-27T18:41:13.4202060Z ##[error]Process completed with exit code 1.\r",
    ].join("\n"),
    [notes]: "2026-11-27T18:13:02.0000000Z ##[error]Process completed with exit code 1.\n",
  };
  const batch135: Scenario = {
    github: pullRequest(rehearsal.branch),
    needs: {
      ...confirmedRun.needs,
      "linux-tests": { result: "success" },
      "windows-paths": { result: "success", outputs: { windows: "true" } },
      windows: { result: "failure" },
      // windows.yml's build: one round of the installer check, as the batch asks.
      build: { result: "success", outputs: { rounds: "[1]" } },
    },
  };

  it("confirms the sweep's failed files and reads no log of a check no confirm answers", async () => {
    const jobs = jobsOf(batch135, [mac, installed, notes]);
    expect(jobs.map((job) => job.name)).toEqual(expect.arrayContaining([mac, installed, notes]));
    const asked: string[] = [];
    expect(
      await outputsOf((core) =>
        failures({
          github: githubOf(jobs, logs, asked),
          context: { repo, runId: rehearsal.run },
          core,
        }),
      ),
    ).toEqual({
      left: "confirm",
      jobs: "Merge batch · Desktop checks / Merge batch · Desktop journeys (Mac; group 1/2)",
      files: "tests/e2e/one-computer-one-row.spec.ts",
      grouped: "passed",
    });
    expect(asked).toEqual([mac]);
  });
});

// The check files of this repository's own version, as main's sort reads
// them from its checkout of the pushed version.
const checkFiles = await readCheckFiles(".");

describe("main's check sorting a push that merged a batch pull request", () => {
  const passed = { id: rehearsal.run, jobs: jobsOf(passedRun) };
  const files = [{ filename: "src/core/session/tools.ts" }, { filename: "docs/testing.md" }];
  const sorted = (input: Partial<Parameters<typeof sortBatchPull>[0]>) =>
    verdictOf(
      sortBatchPull({
        tree: rehearsal.tree,
        runs: [passed],
        files,
        total: files.length,
        checkFiles,
        ...input,
      }),
    );

  it("reads files that are exactly the batch's as covered, whether it passed outright or on its confirm", () => {
    expect(batchPullTree(passed.jobs)).toBe(rehearsal.tree);
    expect(sorted({})).toEqual({ kind: "covered", run: rehearsal.run });
    const confirmed = {
      id: rehearsal.run,
      jobs: jobsOf(confirmedRun, [`${BATCH_PULL_CHECKS}${FAILED_JOB}`]),
    };
    expect(sorted({ runs: [confirmed] })).toEqual({ kind: "covered", run: rehearsal.run });
  });

  it("runs main's own full check for files no batch run passed", () => {
    // Main moved under the batch, so the push holds other files.
    expect(sorted({ tree: "d".repeat(40) })).toEqual({ kind: "full" });
    // A run whose last job did not pass names no tree.
    const failed = { id: rehearsal.run, jobs: jobsOf(passedRun, [PASSED]) };
    expect(batchPullTree(failed.jobs)).toBe(null);
    expect(sorted({ runs: [failed] })).toEqual({ kind: "full" });
    expect(sorted({ runs: [] })).toEqual({ kind: "full" });
    // A job of that name outside the batch's checks is not its last job.
    const outside = [{ ...passed.jobs.at(-1)!, name: PASSED.slice(BATCH_PULL_CHECKS.length) }];
    expect(sorted({ runs: [{ id: rehearsal.run, jobs: outside }] })).toEqual({ kind: "full" });
  });

  // A batch that changed its own check and passed only on its own confirm
  // or retry; a run that passed outright is held below.
  const confirmed = {
    id: rehearsal.run,
    jobs: jobsOf(confirmedRun, [`${BATCH_PULL_CHECKS}${FAILED_JOB}`]),
  };

  it("never reuses a run that leaned on its confirm when the batch changed a file its own check is made of", () => {
    for (const changed of [
      { filename: ".github/workflows/batch-checks.yml" },
      { filename: ".github/workflows/verify.yml" },
      { filename: ".github/actions/linux-desktop/action.yml" },
      // A file of an action the run uses, which a step runs by its path.
      { filename: ".github/actions/electron-download/zips.mjs" },
      // A file removed from the folder of an action the run uses.
      { filename: ".github/actions/linux-desktop/setup.sh" },
      // A check file the run reads under a new name is a changed check file.
      {
        filename: ".github/workflows/verify.yml",
        previous_filename: ".github/workflows/full-check.yml",
      },
    ])
      expect(
        sorted({ runs: [confirmed], files: [...files, changed], total: 3 }),
        changed.filename,
      ).toEqual({
        kind: "full",
      });
    // A list GitHub cut short may hide one.
    expect(sorted({ runs: [confirmed], total: 3001 })).toEqual({ kind: "full" });
  });

  // INF-8458's fix, the captain's pick "Both: rerun less often, and confirm
  // what still reruns": main check #109 reran batch #338's exact version
  // only because the batch changed batch-checks.yml and verify.yml, though
  // its run had passed every job main's full check runs.
  it("reuses the run of a batch that changed its own check files when that run passed every job main's full check runs outright", () => {
    const changed = [
      ...files,
      { filename: ".github/workflows/batch-checks.yml" },
      { filename: ".github/workflows/verify.yml" },
    ];
    expect(sorted({ files: changed, total: 4 })).toEqual({ kind: "covered", run: rehearsal.run });
    // Each job main's full check runs, read from main.yml itself, is needed:
    // a batch run without it, or with it failed, is no cover.
    const mainChecks = runJobNames("main.yml", {
      github: { event_name: "push", sha: rehearsal.head },
      needs: {
        find: { outputs: { alphas: "[]", waited: "false" } },
        sort: { outputs: { kind: "full" } },
      },
    }).filter((name) => /^Main push · (Desktop checks|Linux startup) \/ /.test(name));
    expect(mainChecks).toContain("Main push · Desktop checks / Main push · Browser tests (Linux)");
    for (const name of mainChecks) {
      const own = `${BATCH_PULL_CHECKS}${name.replaceAll("Main push · ", "Merge batch · ")}`;
      expect(passed.jobs.map((job) => job.name)).toContain(own);
      const without = { id: rehearsal.run, jobs: passed.jobs.filter((job) => job.name !== own) };
      expect(sorted({ runs: [without], files: changed, total: 4 }), name).toEqual({ kind: "full" });
      const failed = {
        id: rehearsal.run,
        jobs: passed.jobs.map((job) =>
          job.name === own ? { ...job, conclusion: "failure" } : job,
        ),
      };
      expect(sorted({ runs: [failed], files: changed, total: 4 }), name).toEqual({ kind: "full" });
    }
  });

  it("says why it sorted the push, naming the changed check files", () => {
    const reason = (input: Partial<Parameters<typeof sortBatchPull>[0]>) =>
      sortBatchPull({
        tree: rehearsal.tree,
        pull: rehearsal.number,
        runs: [passed],
        files,
        total: files.length,
        checkFiles,
        ...input,
      }).reason;
    const changed = [...files, { filename: ".github/workflows/verify.yml" }];
    expect(reason({})).toBe(`Batch run ${rehearsal.run} passed on exactly these files.`);
    expect(reason({ files: changed, total: 3 })).toBe(
      `Batch run ${rehearsal.run} passed on exactly these files and passed every job main's full check runs outright; it changed .github/workflows/verify.yml, which its own run reads.`,
    );
    expect(reason({ runs: [confirmed], files: changed, total: 3 })).toBe(
      `Batch run ${rehearsal.run} passed on exactly these files, but it changed .github/workflows/verify.yml, which its own run reads, and that run did not pass every job main's full check runs outright, so main's full check runs.`,
    );
    expect(reason({ runs: [confirmed], total: 3001 })).toBe(
      `Batch run ${rehearsal.run} passed on exactly these files, but GitHub listed only part of its files, so it may have changed a check file its own run reads, and that run did not pass every job main's full check runs outright, so main's full check runs.`,
    );
    expect(reason({ tree: "d".repeat(40) })).toBe(
      `No run of batch pull request #${rehearsal.number} passed on exactly these files, so main's full check runs.`,
    );
  });

  // INF-4347's fix the captain started: "Check main again only for check
  // files the batch did not run, so the alpha does not re-run every journey."
  it("reuses the run of a batch whose changed check files that run never reads", () => {
    for (const changed of [
      { filename: ".github/workflows/release.yml" },
      { filename: ".github/workflows/main.yml" },
      { filename: ".github/workflows/ci.yml" },
      { filename: ".github/workflows/journeys.yml" },
      { filename: ".github/actions/linux-packages/action.yml" },
      // A check file moved out of its folder is one the run could not read.
      { filename: "docs/old-check.yml", previous_filename: ".github/workflows/old-check.yml" },
    ])
      expect(sorted({ files: [...files, changed], total: 3 }), changed.filename).toEqual({
        kind: "covered",
        run: rehearsal.run,
      });
  });

  // The captain, on INF-4893's fix 3: "Rerun only the checks a changed check
  // file drives."
  it("reuses the run of a batch that changed only what the Windows check drives", () => {
    const own = windowsOnlyCheckFiles(checkFiles);
    expect(own).toContain(".github/workflows/windows.yml");
    // An action other checks use too drives them as well.
    for (const path of [".github/actions/pnpm/action.yml", ".github/workflows/verify.yml"])
      expect(own, path).not.toContain(path);
    const changed = { filename: ".github/workflows/windows.yml" };
    expect(sorted({ files: [...files, changed], total: 3 })).toEqual({
      kind: "covered",
      run: rehearsal.run,
    });
    // The same batch that also changes a check file other checks read, and
    // passed only on its confirm, gets the full check.
    expect(
      sorted({
        runs: [confirmed],
        files: [...files, changed, { filename: ".github/workflows/verify.yml" }],
        total: 4,
      }),
    ).toEqual({ kind: "full" });
    // A workflow that names a Windows-only action keeps it Windows-only; a shared one is not.
    const named = new Map(checkFiles);
    named.set(".github/actions/win-only/action.yml", "name: only windows\n");
    named.set(
      ".github/workflows/windows.yml",
      `${checkFiles.get(".github/workflows/windows.yml")}\n      - uses: ./.github/actions/win-only\n`,
    );
    expect(windowsOnlyCheckFiles(named)).toContain(".github/actions/win-only/action.yml");
    named.set(
      ".github/workflows/batch-checks.yml",
      `${checkFiles.get(".github/workflows/batch-checks.yml")}\n      - uses: ./.github/actions/win-only\n`,
    );
    expect(windowsOnlyCheckFiles(named)).not.toContain(".github/actions/win-only/action.yml");
  });

  it("reads the check files the batch's run reaches through its workflows and actions", () => {
    const read = batchRunCheckFiles(checkFiles);
    // The batch's workflow, what it calls, and what that calls in turn.
    for (const path of [
      BATCH_PULL_RUN,
      ".github/workflows/batch-checks.yml",
      ".github/workflows/verify.yml",
      ".github/workflows/source-journeys.yml",
      ".github/workflows/linux-startup.yml",
      // Used from a checkout in another folder: ./Application Support/firstmate/.github/actions/pnpm.
      ".github/actions/pnpm/action.yml",
      // A whole action's folder, the file a step runs included.
      ".github/actions/electron-download/zips.mjs",
    ])
      expect(read, path).toContain(path);
    for (const path of [".github/workflows/release.yml", ".github/workflows/main.yml"])
      expect(read, path).not.toContain(path);
    const named = new Map(checkFiles);
    const checks = ".github/workflows/batch-checks.yml";
    named.set(
      checks,
      `# The alpha's own check is .github/workflows/release.yml.\n${checkFiles.get(checks)}`,
    );
    expect(batchRunCheckFiles(named)).not.toContain(".github/workflows/release.yml");
    named.set(
      checks,
      `${checkFiles.get(checks)}\n      - run: cat .github/workflows/release.yml\n`,
    );
    expect(batchRunCheckFiles(named)).toContain(".github/workflows/release.yml");
  });

  it("reads the merged pull request, its files and its own run from GitHub", async () => {
    const merge = "5d8e2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d";
    // An outside pull request the batch carried, which GitHub may name with the batch's merge.
    let carried: object[] = [];
    const github = {
      rest: {
        repos: {
          listPullRequestsAssociatedWithCommit: async ({ commit_sha }: { commit_sha: string }) => ({
            data:
              commit_sha === merge
                ? [
                    ...carried,
                    {
                      number: rehearsal.number,
                      merge_commit_sha: merge,
                      head: {
                        ref: rehearsal.branch,
                        sha: rehearsal.head,
                        repo: { full_name: REPOSITORY },
                      },
                      base: { ref: "main", repo: { full_name: REPOSITORY } },
                    },
                  ]
                : [],
          }),
        },
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            expect(pull_number).toBe(rehearsal.number);
            return { data: { changed_files: files.length } };
          },
          listFiles: "files",
        },
        actions: { listWorkflowRuns: "runs", listJobsForWorkflowRun: "jobs" },
      },
      paginate: async (method: string, parameters: Record<string, unknown>) => {
        if (method === "files") return files;
        if (method === "runs") {
          expect(parameters).toMatchObject({
            workflow_id: "batch-pull-request.yml",
            head_sha: rehearsal.head,
            event: "pull_request",
          });
          // A run of another version of the branch is not this version's.
          return [{ ...run("success"), id: 7, head_sha: "e".repeat(40) }, run("success")];
        }
        expect(parameters).toMatchObject({ run_id: rehearsal.run, filter: "latest" });
        return passed.jobs;
      },
    };
    const push = { sha: merge, tree: rehearsal.tree, checkFiles };
    expect(verdictOf(await readMainPush(github, repo, push))).toEqual({
      kind: "covered",
      run: rehearsal.run,
    });
    expect(verdictOf(await readMainPush(github, repo, { ...push, tree: "d".repeat(40) }))).toEqual({
      kind: "full",
    });
    // Intent: INF-7279's approved plan, a batch carrying an outside pull request merges as the
    // batch it is: its push reuses the batch's own run, never left to the next batch as an outside merge.
    carried = [
      {
        number: 111,
        merge_commit_sha: merge,
        head: { ref: "patch-1", sha: "f".repeat(40), repo: { full_name: "someone/infinitary" } },
        base: { ref: "main", repo: { full_name: REPOSITORY } },
      },
    ];
    expect(verdictOf(await readMainPush(github, repo, push))).toEqual({
      kind: "covered",
      run: rehearsal.run,
    });
    carried = [];
    // A fork's branch of that name is no batch: main's sort reads it as an
    // outside pull request (below).
    // A commit that merged no pull request is checked in full.
    expect((await readMainPush(github, repo, { ...push, sha: rehearsal.base })).reason).toBe(
      "GitHub named no pull request this commit merged, so main's full check runs.",
    );
    expect(verdictOf(await readMainPush(github, repo, { ...push, sha: rehearsal.base }))).toEqual({
      kind: "full",
    });
  });
});

// INF-6982, the captain: "make outside PRs not trigger this at all, and
// simply ride my next alpha cut from my batches". A push that merged an
// outside pull request is left to the next batch, once main's check
// accounted for the commit before it.
describe("main's check leaving a push that merged an outside pull request to the next batch", () => {
  const merge = "7c1e9a4b2d3f5061728394a5b6c7d8e9f0a1b2c3";
  const parent = "3b5d7f9a1c2e4f6081a2b3c4d5e6f708192a3b4c";
  const outsidePull = (from: string | null, branch = "fix-card-spacing") => ({
    number: 93,
    merge_commit_sha: merge,
    head: { ref: branch, sha: "f".repeat(40), repo: from === null ? null : { full_name: from } },
    base: { ref: "main", repo: { full_name: REPOSITORY } },
  });
  const mainRun = (conclusion: string | null, status = "completed") => ({
    id: 45600000001,
    head_sha: parent,
    event: "push",
    status,
    conclusion,
  });
  type MainRun = ReturnType<typeof mainRun>;
  const githubOf = ({
    pull = outsidePull("someone/infinitary") as ReturnType<typeof outsidePull> | undefined,
    runs = [] as MainRun[],
    jobs = [] as string[],
  }) => ({
    rest: {
      repos: {
        listPullRequestsAssociatedWithCommit: async ({ commit_sha }: { commit_sha: string }) => ({
          data: commit_sha === merge && pull ? [pull] : [],
        }),
        getCommit: async ({ ref }: { ref: string }) => {
          expect(ref).toBe(merge);
          return { data: { sha: merge, parents: [{ sha: parent }] } };
        },
      },
      actions: {
        listWorkflowRuns: async (parameters: Record<string, unknown>) => {
          expect(parameters).toMatchObject({
            workflow_id: "main.yml",
            head_sha: parent,
            event: "push",
          });
          return { data: { workflow_runs: runs } };
        },
        listJobsForWorkflowRun: async ({ run_id }: { run_id: number }) => {
          expect(run_id).toBe(45600000001);
          return {
            data: jobs.map((name) => ({ name, status: "completed", conclusion: "cancelled" })),
          };
        },
      },
    },
    paginate: async <T>(list: (parameters: T) => Promise<{ data: unknown[] }>, parameters: T) =>
      (await list(parameters)).data,
  });
  const push = { sha: merge, tree: rehearsal.tree, checkFiles };
  const sort = async (input: Parameters<typeof githubOf>[0]) =>
    verdictOf(await readMainPush(githubOf(input), repo, push));
  // The jobs main.yml's own run shows on a push it leaves to the next batch.
  const left = runJobNames("main.yml", {
    github: { event_name: "push", sha: parent },
    needs: {
      find: { outputs: { alphas: "[]", waited: "false" } },
      sort: { outputs: { kind: "outside", pull: "64" } },
    },
  });

  it("leaves it to the next batch once main's run before it checked its commit or left it too", async () => {
    expect(await sort({ runs: [mainRun("success")] })).toEqual({ kind: "outside", pull: 93 });
    expect(await sort({ runs: [mainRun("failure")] })).toEqual({ kind: "outside", pull: 93 });
    // Two outside merges in a row: the run before was itself left.
    expect(left).toContain("Main push · Left to the next batch (pull request 64)");
    expect(await sort({ runs: [mainRun("cancelled")], jobs: left })).toEqual({
      kind: "outside",
      pull: 93,
    });
    // A fork's branch named like a batch is no batch, so it has no run to reuse.
    expect(
      await sort({
        pull: outsidePull("someone/infinitary", rehearsal.branch),
        runs: [mainRun("success")],
      }),
    ).toEqual({ kind: "outside", pull: 93 });
    // A pull request from a copy since deleted is still an outside one.
    expect(await sort({ pull: outsidePull(null), runs: [mainRun("success")] })).toEqual({
      kind: "outside",
      pull: 93,
    });
  });

  it("checks it in full when main's check never accounted for the commit before it", async () => {
    // A batch whose waiting run a newer push replaced shows no job at all.
    expect(await sort({ runs: [mainRun("cancelled")] })).toEqual({ kind: "full" });
    // One that cancelled itself after its alpha wait, because main moved, or
    // a paused one, shows the wait's jobs and no left job.
    const waited = runJobNames("main.yml", {
      github: { event_name: "push", sha: parent },
      // It waited for the alpha cut from main run 204, as alpha-wait.yml names it.
      needs: {
        find: { outputs: { alphas: "[204]", waited: "true" } },
        sort: { outputs: { kind: "full" } },
      },
    }).filter((name) => name.includes("Alpha cut wait"));
    expect(waited.length).toBeGreaterThan(0);
    expect(await sort({ runs: [mainRun("cancelled")], jobs: waited })).toEqual({ kind: "full" });
    // Still running, or no run at all, such as a docs-only push.
    expect(await sort({ runs: [mainRun(null, "in_progress")] })).toEqual({ kind: "full" });
    expect(await sort({ runs: [] })).toEqual({ kind: "full" });
  });

  it("never leaves a pull request from the project's own branch", async () => {
    expect(await sort({ pull: outsidePull(REPOSITORY), runs: [mainRun("success")] })).toEqual({
      kind: "full",
    });
  });
});

describe("the alpha's proof following a covered push to a batch pull request's run", () => {
  const proof = { runId: rehearsal.run, attempt: 1, url: run("success").html_url, journeys: true };

  it("accepts a run that passed every check on exactly the alpha source's files", () => {
    const jobs = jobsOf(passedRun);
    expect(verifyBatchEvidence(run("success"), jobs, REPOSITORY, rehearsal.tree)).toEqual(proof);
    expect(() => verifyBatchEvidence(run("success"), jobs, REPOSITORY, "d".repeat(40))).toThrow(
      "other files",
    );
    // A batch whose checks did not all run proves nothing.
    const short = jobs.filter((job) => !job.name.endsWith("(Mac)"));
    expect(() => verifyBatchEvidence(run("success"), short, REPOSITORY, rehearsal.tree)).toThrow(
      "every full-check owner",
    );
  });

  it("accepts a run that failed a check and passed its confirm, and no other failed run", () => {
    const failed = `${BATCH_PULL_CHECKS}${FAILED_JOB}`;
    const jobs = jobsOf(confirmedRun, [failed]);
    expect(verifyBatchEvidence(run("failure"), jobs, REPOSITORY, rehearsal.tree)).toEqual(proof);
    // The confirm failed, or never ran.
    const confirm = jobs.find((job) => job.name === groupConfirmOf(FAILED_JOB))!;
    expect(() =>
      verifyBatchEvidence(
        run("failure"),
        jobs.map((job) => (job === confirm ? { ...job, conclusion: "failure" } : job)),
        REPOSITORY,
        rehearsal.tree,
      ),
    ).toThrow("successful batch run");
    expect(() =>
      verifyBatchEvidence(run("failure"), jobsOf(passedRun, [failed]), REPOSITORY, rehearsal.tree),
    ).toThrow("successful batch run");
  });

  it("refuses a run that is not a batch pull request's own", () => {
    const jobs = jobsOf(passedRun);
    for (const other of [
      { head_branch: "fm/task-573def9c" },
      { event: "workflow_dispatch" },
      { head_repository: { full_name: "someone/infinitary" } },
      { status: "in_progress" },
      { path: ".github/workflows/ci.yml" },
    ])
      expect(
        () =>
          verifyBatchEvidence({ ...run("success"), ...other }, jobs, REPOSITORY, rehearsal.tree),
        JSON.stringify(other),
      ).toThrow("successful batch run");
  });
});

// The approved replacement of the job that watched each batch run until its
// first failure (INF-4493's spec): each row is one way a batch run ends, with
// the verdict the run gave while that job read the first failure, its last
// job's pass or not, which the alpha's proof follows. The failures job, each
// Linux test group's own confirm and the alpha's proof read the row's jobs
// and logs as GitHub gives them, and the batch's verdict and the proof stay
// what they were.
describe("the batch's verdict and the alpha's proof, as they stood with the first-failure job", () => {
  const SWEEP = "Merge batch · Desktop checks / Merge batch · ";
  const unit = `${SWEEP}${FAILED_JOB.slice(FAILED_JOB.lastIndexOf(" · ") + " · ".length)}`;
  const macJourneys = `${SWEEP}Desktop journeys (Mac; group 2/2)`;
  const macNative = `${SWEEP}Native tests, replay and package (Mac)`;
  const linuxJourney = `${SWEEP}Linux journeys / Merge batch · App journeys (Linux; serial group 3/3)`;
  const codeChecks = `${SWEEP}Code checks and build (Linux)`;
  const noFile = "2026-11-08T08:05:48.9690171Z ##[error]Process completed with exit code 1.\n";
  // A Mac lane whose journey failed and whose package step failed after it:
  // the whole log names the journey's file.
  const mixed = `${playwrightLog("now-collapse.spec.ts")}2026-11-15T02:40:12.0000000Z ##[error]The universal app's package check failed.\n${noFile}`;

  type Row = {
    row: string;
    /** The verdict with the first-failure job: whether the batch's last job passed. */
    verdict: boolean;
    /** Each failed job of the checks (without the checks' lead) and its log; null is a log GitHub cannot give. */
    failed?: Record<string, string | null>;
    /** Jobs the code checks' stop cancelled. */
    cancelled?: string[];
    /** What each confirm's rounds did on the files it ran. */
    rounds?: { group?: string; linux?: string; mac?: string };
    runCancelled?: boolean;
  };
  const rows: Row[] = [
    { row: "every check passed", verdict: true },
    {
      row: "a Linux test group failed, and its files passed three rounds",
      verdict: true,
      failed: { [unit]: FAILED_LOG },
      rounds: { group: "success" },
    },
    {
      row: "a Linux test group failed, and its files failed again",
      verdict: false,
      failed: { [unit]: FAILED_LOG },
      rounds: { group: "failure" },
    },
    {
      row: "a Linux test group failed, and its log named no test file",
      verdict: false,
      failed: { [unit]: noFile },
    },
    {
      row: "a Linux test group failed, and GitHub could not give its log",
      verdict: false,
      failed: { [unit]: null },
    },
    {
      row: "a Linux test group and a Mac lane failed, and both passed their rounds",
      verdict: true,
      failed: { [unit]: FAILED_LOG, [macJourneys]: playwrightLog("now-collapse.spec.ts") },
      rounds: { group: "success", mac: "success" },
    },
    {
      row: "a Linux test group and a Mac lane failed, and the Mac lane's files failed again",
      verdict: false,
      failed: { [unit]: FAILED_LOG, [macJourneys]: playwrightLog("now-collapse.spec.ts") },
      rounds: { group: "success", mac: "failure" },
    },
    {
      row: "a grouped Mac journey failed, and only Linux could confirm its file",
      verdict: false,
      failed: { [macJourneys]: playwrightLog("devices-address.spec.ts") },
      rounds: { linux: "success" },
    },
    {
      row: "Mac and Linux journeys failed, and only the Linux confirmation passed",
      verdict: false,
      failed: {
        [macJourneys]: playwrightLog("devices-address.spec.ts"),
        [linuxJourney]: playwrightLog("main-thread-freeze.spec.ts"),
      },
      rounds: { linux: "success", mac: "failure" },
    },
    {
      row: "Mac and Linux journeys failed, and both confirmations passed",
      verdict: true,
      failed: {
        [macJourneys]: playwrightLog("devices-address.spec.ts"),
        [linuxJourney]: playwrightLog("main-thread-freeze.spec.ts"),
      },
      rounds: { linux: "success", mac: "success" },
    },
    {
      row: "a Mac lane failed a journey and its package step, and the journey passed three rounds",
      verdict: true,
      failed: { [macNative]: mixed },
      rounds: { mac: "success" },
    },
    {
      row: "a Linux journey failed, and its file passed three rounds",
      verdict: true,
      failed: { [linuxJourney]: playwrightLog("main-thread-freeze.spec.ts") },
      rounds: { linux: "success" },
    },
    {
      row: "a Linux journey failed, and its log named no test file",
      verdict: false,
      failed: { [linuxJourney]: noFile },
    },
    {
      row: "the code checks failed, and the stop cancelled the test groups",
      verdict: false,
      failed: { [codeChecks]: noFile },
      cancelled: [unit, macJourneys],
    },
    { row: "the run was cancelled", verdict: false, runCancelled: true },
  ];

  const resultOf = (names: string[], under: string) =>
    names.some((name) => name.startsWith(under)) ? "failure" : "success";

  /** The row's run end to end: its verdict and whether the alpha's proof accepts it. */
  async function replay({ failed = {}, cancelled = [], rounds = {}, runCancelled = false }: Row) {
    const failing = Object.keys(failed);
    const ended = [...failing, ...cancelled];
    const needs: NonNullable<Scenario["needs"]> = {
      batch: read,
      sweep: { result: resultOf(ended, "Merge batch · Desktop checks / ") },
      "critical-path": { result: resultOf(ended, "Merge batch · Critical-path journey / ") },
      startup: { result: resultOf(ended, "Merge batch · Linux startup / ") },
      notes: { result: resultOf(ended, "Merge batch · Release notes ") },
      "linux-tests": {
        result: cancelled.includes(unit)
          ? "cancelled"
          : failing.includes(unit)
            ? "failure"
            : "success",
      },
      "confirm-later": { result: "skipped" },
      // A batch that touches no Windows-relevant file, so its Windows check skips.
      "windows-paths": { result: "success", outputs: { windows: "false" } },
      windows: { result: "skipped" },
      "mac-retry": { result: "skipped" },
    };
    const scenario = (): Scenario => ({
      github: pullRequest(rehearsal.branch),
      needs: { ...needs },
    });
    const conclusions = new Map<string, string>([
      ...failing.map((name) => [`${BATCH_PULL_CHECKS}${name}`, "failure"] as const),
      ...cancelled.map((name) => [`${BATCH_PULL_CHECKS}${name}`, "cancelled"] as const),
    ]);
    const logs = Object.fromEntries(
      Object.entries(failed).map(([name, log]) => [`${BATCH_PULL_CHECKS}${name}`, log]),
    );
    const listed = () =>
      runJobNames("batch-pull-request.yml", scenario()).map((name, index) => ({
        id: index + 1,
        name,
        run_id: rehearsal.run,
        run_attempt: 1,
        head_sha: rehearsal.head,
        status: "completed",
        conclusion: conclusions.get(name) ?? "success",
      }));
    for (const name of conclusions.keys())
      expect(
        listed().map((job) => job.name),
        name,
      ).toContain(name);
    // Each test group's own confirm, once the test groups ended.
    for (const job of listed().filter((job) =>
      job.name.startsWith(`${BATCH_PULL_CHECKS}${BATCH_PULL_GROUP_CONFIRM}`),
    )) {
      const group = job.name.slice(`${BATCH_PULL_CHECKS}${BATCH_PULL_GROUP_CONFIRM}`.length);
      const { found } = await outputsOf((core) =>
        groupFailure({
          github: githubOf(listed(), logs),
          context: { repo, runId: rehearsal.run },
          core,
          group,
        }),
      );
      conclusions.set(
        job.name,
        found === "none" ? "success" : found === "confirm" ? rounds.group! : "failure",
      );
    }
    // Once every check ended, when one failed.
    let verdict = false;
    if (!runCancelled) {
      if (workflowValue(String(workflow("batch-checks.yml").jobs.failures!.if), { needs })) {
        const outputs = await outputsOf((core) =>
          failures({
            github: githubOf(listed(), logs),
            context: { repo, runId: rehearsal.run },
            core,
          }),
        );
        needs.failures = { result: "success", outputs };
        const results = listed()
          .filter((job) => job.name.startsWith(`${BATCH_PULL_CHECKS}${BATCH_PULL_CONFIRM}`))
          .map((job) => {
            const platform = job.name.endsWith("(Mac, later failures)") ? "mac" : "linux";
            const result = rounds[platform] ?? "skipped";
            conclusions.set(job.name, result);
            return result;
          });
        if (results.length)
          needs["confirm-later"] = {
            result: results.includes("failure")
              ? "failure"
              : results.every((result) => result === "success")
                ? "success"
                : "skipped",
          };
      } else needs.failures = { result: "skipped" };
      verdict = Boolean(
        workflowValue(String(workflow("batch-checks.yml").jobs.passed!.if), { needs }),
      );
    }
    const jobs = listed().filter((job) => job.name !== PASSED || verdict);
    const conclusion =
      ended.length || runCancelled ? (runCancelled ? "cancelled" : "failure") : "success";
    let proved = true;
    try {
      verifyBatchEvidence(run(conclusion), jobs, REPOSITORY, rehearsal.tree);
    } catch {
      proved = false;
    }
    return { verdict, proved };
  }

  for (const row of rows)
    it(`gives the same verdict when ${row.row}`, async () => {
      expect(await replay(row)).toEqual({ verdict: row.verdict, proved: row.verdict });
    });
});
