import { englishOf, said } from "@shared/i18n/said";
import { offeringKey } from "@shared/modelSlots";
import { type ComputerSignIns, signInPlace } from "@shared/signIns";
import { expect, it, vi } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  reboot,
  setup,
} from "../../../tests/helpers/crewHarness";
import {
  luna,
  realRouting,
  reroutedNotes,
  routedModels,
  servedThere,
  sol,
  startedOnSol,
  terra,
  waitNotes,
} from "../../../tests/helpers/leftModelWorld";
import type { CrewMachines } from "../placed/crewMachines";
import { PlacedAccounts } from "../placed/placedAccounts";
import type { Router } from "../routing/router";
import type { AccountAttachment } from "./crewSupervisorOptions";

fakeCrewTimersEachTest();

it("routes a task on a computer that runs work among that computer's own models and account", async () => {
  const routing = realRouting([sol, terra, luna]);
  const crewmate = fakeCrewmate({ model: sol });
  const h = setup(crewmate, { realRouter: routing.make });
  const taskId = await startedOnSol(h, crewmate);
  h.tasks.placement.setDevice(taskId, "mini");
  // Terra and Luna both take high here; only Luna is signed in there.
  routing.takeSolOffEveryLevel();
  routing.placeHigh(luna);
  const machines = {
    served: async () =>
      servedThere({
        available: [luna],
        catalog: [
          { provider: "codex", id: luna.id, label: luna.id, effectivePercentRemaining: 80 },
        ],
        note: "the computer's own sign-ins",
        accounts: new Map([["openai-codex", "there-codex"]]),
        modelAccounts: new Map(),
        // Only its Codex account serves Luna there now.
        servesNow: (account: string | undefined, model: { id: string }) =>
          account === "there-codex" && model.id === luna.id,
      }),
  } as unknown as CrewMachines;
  // The one rule compares that computer's own accounts on its selector, and
  // its comparison is recorded once the move commits (INF-8661 part 3).
  const recorded = vi.fn();
  const pickForSpawn = vi.fn(async () => ({
    accountId: "there-codex",
    record: recorded,
    selected: () => {},
  }));
  const accounts: AccountAttachment = {
    selectForSpawn: vi.fn(async () => undefined),
    pickForSpawn,
    reselectForResume: vi.fn(async () => ({ changed: false })),
    labelOf: () => "personal",
  };
  const relaunched = reboot(h, vi.fn(), {
    router: h.router as unknown as Router,
    machines,
    accounts,
  });

  const routed = await relaunched.reopenModel(taskId, "mini", false);
  expect(routed).toMatchObject({ model: luna, accountId: "there-codex" });
  expect(pickForSpawn.mock.calls.map((call) => (call as unknown[])[3])).toEqual(["mini"]);
  // Nothing is recorded until that computer answers a conversation opened on Luna.
  expect(routedModels(h, taskId)).toEqual([sol.id]);
  expect(reroutedNotes(h, taskId)).toHaveLength(0);
  expect(
    typeof routed === "object" && (await routed.commit({ model: luna, account: "there-codex" })),
  ).toBe("committed");
  expect(routedModels(h, taskId)).toEqual([sol.id, luna.id]);
  expect(reroutedNotes(h, taskId)).toHaveLength(1);
  expect(recorded).toHaveBeenCalledTimes(1);
  // Luna holds a level: the next reopen there keeps it.
  expect(await relaunched.reopenModel(taskId, "mini", false)).toBeUndefined();
  await relaunched.disposeAll();
});

it("waits on a computer that runs work when none of its sign-ins serves a model", async () => {
  const routing = realRouting();
  const crewmate = fakeCrewmate({ model: sol });
  const h = setup(crewmate, { realRouter: routing.make });
  const taskId = await startedOnSol(h, crewmate);
  h.tasks.placement.setDevice(taskId, "mini");
  routing.takeSolOffEveryLevel();
  const machines = {
    served: async () =>
      servedThere({
        available: [],
        catalog: [],
        note: "the computer's own sign-ins",
        accounts: new Map(),
        modelAccounts: new Map(),
      }),
  } as unknown as CrewMachines;
  const relaunched = reboot(h, vi.fn(), { router: h.router as unknown as Router, machines });

  expect(await relaunched.reopenModel(taskId, "mini", false)).toBe("wait");
  expect(routedModels(h, taskId)).toEqual([sol.id]);
  expect(waitNotes(h, taskId)).toHaveLength(1);
  await relaunched.disposeAll();
});

it("stops waiting on a computer that runs work once a model only it serves takes a level", async () => {
  // The board offers Luna, which only that computer's sign-in serves.
  const routing = realRouting([sol, terra], [sol, terra, luna]);
  const crewmate = fakeCrewmate({ model: sol });
  const h = setup(crewmate, { realRouter: routing.make });
  const taskId = await startedOnSol(h, crewmate);
  h.tasks.placement.setDevice(taskId, "mini");
  routing.takeSolOffEveryLevel();
  // That computer lists Sol, Terra and Luna, but its account serves only
  // Luna, which the person took off every level.
  routing.takeOffEveryLevel(luna);
  const machines = {
    served: async () =>
      servedThere({
        available: [sol, terra, luna],
        catalog: [],
        note: "the computer's own sign-ins",
        accounts: new Map(),
        modelAccounts: new Map([[offeringKey(luna), "acct-there"]]),
      }),
    servedState: () => "luna",
  } as unknown as CrewMachines;
  const relaunched = reboot(h, vi.fn(), { router: h.router as unknown as Router, machines });
  expect(await relaunched.reopenModel(taskId, "mini", false)).toBe("wait");
  expect(relaunched.moves.waitsForModel(taskId)).toBe(true);

  routing.placeHigh(luna);
  expect(relaunched.moves.waitsForModel(taskId)).toBe(false);
  await relaunched.disposeAll();
});

// INF-5438 finding 6: on this Mac a replacement routes only to an account
// that lists it, so the conversation opens on the model it announces.
it("records the account a computer that runs work bound, and passes the model over when it does not serve it", async () => {
  const routing = realRouting([sol, terra, luna]);
  const crewmate = fakeCrewmate({ model: sol });
  const h = setup(crewmate, { realRouter: routing.make });
  const taskId = await startedOnSol(h, crewmate);
  h.tasks.placement.setDevice(taskId, "mini");
  routing.takeSolOffEveryLevel();
  routing.placeHigh(luna);
  const machines = {
    served: async () =>
      servedThere({
        available: [luna],
        catalog: [
          { provider: "codex", id: luna.id, label: luna.id, effectivePercentRemaining: 80 },
        ],
        note: "the computer's own sign-ins",
        accounts: new Map([["openai-codex", "there-codex"]]),
        modelAccounts: new Map(),
        // Only its Codex account serves Luna there now.
        servesNow: (account: string | undefined, model: { id: string }) =>
          account === "there-codex" && model.id === luna.id,
      }),
  } as unknown as CrewMachines;
  const relaunched = reboot(h, vi.fn(), { router: h.router as unknown as Router, machines });

  // That computer bound another account, one that does not serve Luna there.
  const first = await relaunched.reopenModel(taskId, "mini", false);
  expect(
    typeof first === "object" && (await first.commit({ model: luna, account: "there-other" })),
  ).toBe("again");
  expect(routedModels(h, taskId)).toEqual([sol.id]);
  // Luna is passed over, and nothing else there can take the task.
  expect(await relaunched.reopenModel(taskId, "mini", false)).toBe("wait");
  expect(waitNotes(h, taskId)).toHaveLength(1);

  // Tried again, it bound the account that serves Luna: that one is recorded.
  const second = await relaunched.reopenModel(taskId, "mini", false);
  expect(
    typeof second === "object" && (await second.commit({ model: luna, account: "there-codex" })),
  ).toBe("committed");
  expect(routedModels(h, taskId)).toEqual([sol.id, luna.id]);
  const row = h.db
    .prepare(
      "SELECT facts_json FROM decisions WHERE kind = 'routing' AND task_id = ? ORDER BY id DESC LIMIT 1",
    )
    .get(taskId) as { facts_json: string | null };
  expect(JSON.parse(row.facts_json ?? "{}").accountId).toBe("there-codex");
  await relaunched.disposeAll();
});

// INF-5438 round 6 finding 8: before this Mac's accounts said what they
// serve, an empty pool is not membership - nothing opens and nothing is
// said - and once they have, the task routes again as usual.
it("commits a move on a computer that runs work only for an account there that lists the model", async () => {
  const routing = realRouting([sol, terra, luna]);
  const crewmate = fakeCrewmate({ model: sol });
  const h = setup(crewmate, { realRouter: routing.make });
  const taskId = await startedOnSol(h, crewmate);
  h.tasks.placement.setDevice(taskId, "mini");
  routing.takeSolOffEveryLevel();
  routing.placeHigh(luna);
  // Its pinned Codex account lists no Luna; another lists it.
  const machines = {
    served: async () =>
      servedThere({
        available: [luna],
        catalog: [
          { provider: "codex", id: luna.id, label: luna.id, effectivePercentRemaining: 80 },
        ],
        note: "the computer's own sign-ins",
        accounts: new Map([["openai-codex", "there-pinned"]]),
        modelAccounts: new Map([[offeringKey(luna), "there-luna"]]),
        servedBy: new Map([[offeringKey(luna), new Set(["there-luna"])]]),
        servesNow: (account: string | undefined, model: { id: string }) =>
          account === "there-luna" && model.id === luna.id,
      }),
  } as unknown as CrewMachines;
  const relaunched = reboot(h, vi.fn(), { router: h.router as unknown as Router, machines });
  const commitOn = async (account?: string) => {
    const routed = await relaunched.reopenModel(taskId, "mini", false);
    if (typeof routed !== "object") throw new Error(`no route: ${routed}`);
    expect(routed.accountId).toBe("there-luna");
    return routed.commit({ model: luna, ...(account ? { account } : {}) });
  };

  // It bound none of its accounts (its own Claude login, say): nothing is recorded.
  expect(await commitOn()).toBe("again");
  expect(await relaunched.reopenModel(taskId, "mini", false)).toBe("wait");
  // It bound its pinned account, which does not list Luna: nothing is recorded.
  expect(await commitOn("there-pinned")).toBe("again");
  expect(routedModels(h, taskId)).toEqual([sol.id]);
  expect(await relaunched.reopenModel(taskId, "mini", false)).toBe("wait");
  expect(await commitOn("there-luna")).toBe("committed");
  expect(routedModels(h, taskId)).toEqual([sol.id, luna.id]);
  await relaunched.disposeAll();
});

// INF-5438 round 7 finding 2: what that computer serves is read again once
// the conversation opened there; an account that stopped listing the model
// meanwhile records nothing.
it("reads again what a computer that runs work serves before it commits a move there", async () => {
  const routing = realRouting([sol, terra, luna]);
  const crewmate = fakeCrewmate({ model: sol });
  const h = setup(crewmate, { realRouter: routing.make });
  const taskId = await startedOnSol(h, crewmate);
  h.tasks.placement.setDevice(taskId, "mini");
  routing.takeSolOffEveryLevel();
  routing.placeHigh(luna);
  let listsLuna = true;
  const machines = {
    served: async () =>
      servedThere({
        available: [luna],
        catalog: [
          { provider: "codex", id: luna.id, label: luna.id, effectivePercentRemaining: 80 },
        ],
        note: "the computer's own sign-ins",
        accounts: new Map([["openai-codex", "there-codex"]]),
        modelAccounts: new Map(listsLuna ? [[offeringKey(luna), "there-codex"]] : []),
        servedBy: new Map(listsLuna ? [[offeringKey(luna), new Set(["there-codex"])]] : []),
      }),
  } as unknown as CrewMachines;
  const relaunched = reboot(h, vi.fn(), { router: h.router as unknown as Router, machines });
  const routed = await relaunched.reopenModel(taskId, "mini", false);
  if (typeof routed !== "object") throw new Error(`no route: ${routed}`);
  // While the conversation opened there, that account stopped listing Luna.
  listsLuna = false;
  expect(await routed.commit({ model: luna, account: "there-codex" })).toBe("again");
  expect(routedModels(h, taskId)).toEqual([sol.id]);
  expect(reroutedNotes(h, taskId)).toEqual([]);
  await relaunched.disposeAll();
});

// INF-5438 round 7 finding 9: an older computer holding the task's
// conversation open waits because only its update lets the task move, even
// when another model there can take it; it says that reason once, and the
// wait ends when that computer no longer holds the conversation.
it("tells why an older computer holding the conversation open waits, and stops waiting once it holds none", async () => {
  const routing = realRouting([sol, terra, luna]);
  const crewmate = fakeCrewmate({ model: sol });
  const h = setup(crewmate, { realRouter: routing.make });
  const taskId = await startedOnSol(h, crewmate);
  h.tasks.placement.setDevice(taskId, "mini");
  routing.takeSolOffEveryLevel();
  routing.placeHigh(luna);
  let held = true;
  const machines = {
    served: async () =>
      servedThere({
        available: [luna],
        catalog: [
          { provider: "codex", id: luna.id, label: luna.id, effectivePercentRemaining: 80 },
        ],
        note: "the computer's own sign-ins",
        accounts: new Map([["openai-codex", "there-codex"]]),
        modelAccounts: new Map([[offeringKey(luna), "there-codex"]]),
      }),
    servedState: () => "luna",
    nameOf: () => "Mac mini",
    conversationOpen: () => held,
  } as unknown as CrewMachines;
  const relaunched = reboot(h, vi.fn(), { router: h.router as unknown as Router, machines });

  expect(await relaunched.reopenModel(taskId, "mini", true)).toBe("wait");
  expect(await relaunched.reopenModel(taskId, "mini", true)).toBe("wait");
  const update = englishOf(
    said("crewmateWaitsForUpdate", {
      left: h.router?.modelLabel(sol) ?? "",
      computer: "Mac mini",
    }),
  );
  expect(waitNotes(h, taskId)).toEqual([update]);
  expect(relaunched.moves.modelWaitWords(taskId)).toBe(update);
  expect(relaunched.moves.waitsForModel(taskId)).toBe(true);
  // That computer restarted and holds the conversation no more.
  held = false;
  expect(relaunched.moves.waitsForModel(taskId)).toBe(false);
  expect(await relaunched.reopenModel(taskId, "mini", false)).toMatchObject({ model: luna });
  await relaunched.disposeAll();
});

// INF-5438 round 8 finding 3: a conversation created anew for a model the
// task names, which comes back on another model, takes no words and moves
// nothing.
it("binds a replacement there to an account with allowance left, and tries its sibling after a wrong open", async () => {
  const routing = realRouting([sol, terra, luna]);
  const crewmate = fakeCrewmate({ model: sol });
  const h = setup(crewmate, { realRouter: routing.make });
  const taskId = await startedOnSol(h, crewmate);
  h.tasks.placement.setDevice(taskId, "mini");
  routing.takeSolOffEveryLevel(luna);
  const reading = (accountId: string, percentRemaining: number) => ({
    provider: "codex",
    label: "Codex",
    accountId,
    status: "ok" as const,
    stale: false,
    windows: [{ id: "five_hour", label: "5h", percentRemaining }],
  });
  let pinnedLeft = 0;
  const codex = (id: string, pinned: boolean) => ({
    id,
    providerId: "openai-codex",
    kind: "subscription_oauth" as const,
    label: id,
    enabled: true,
    connected: true,
    pinned,
    createdAt: 1,
  });
  // What that computer says of its two Codex accounts, both listing Luna;
  // the home binds there by that computer's selector, as it does for real.
  const report = (): ComputerSignIns => ({
    providers: [],
    accounts: [codex("there-pinned", true), codex("there-funded", false)],
    quota: {
      generatedAt: new Date().toISOString(),
      fetchedAt: Date.now(),
      providers: [reading("there-pinned", pinnedLeft), reading("there-funded", 60)],
    },
    served: [
      { accountId: "there-pinned", models: [luna] },
      { accountId: "there-funded", models: [luna] },
    ],
  });
  const there = new PlacedAccounts({
    signIns: async () => report(),
    catalogModels: () => [{ ...luna, name: luna.id }],
    placeOf: () => signInPlace({ name: "Mac mini", onThisMac: false }),
    selectors: () => computerSelectors(report),
    now: Date.now,
  });
  const machines = {
    served: (machine: string, fresh?: boolean, taskId?: string) =>
      there.served(machine, fresh, taskId),
  } as unknown as CrewMachines;
  const relaunched = reboot(h, vi.fn(), { router: h.router as unknown as Router, machines });
  const route = async () => {
    const routed = await relaunched.reopenModel(taskId, "mini", false);
    if (typeof routed !== "object") throw new Error(`no route: ${routed}`);
    return routed;
  };
  // The pinned account's allowance there is spent: the funded sibling.
  expect((await route()).accountId).toBe("there-funded");

  // Both have allowance; the pinned one opens it on Sol: its sibling next.
  pinnedLeft = 70;
  const first = await route();
  expect(first.accountId).toBe("there-pinned");
  expect(await first.commit({ model: sol, account: "there-pinned" })).toBe("again");
  const next = await route();
  expect(next.accountId).toBe("there-funded");
  expect(await next.commit({ model: luna, account: "there-funded" })).toBe("committed");
  expect(routedModels(h, taskId)).toEqual([sol.id, luna.id]);
  await relaunched.disposeAll();
});
