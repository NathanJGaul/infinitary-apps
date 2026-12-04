import { UPDATE_SAVE_LIMIT_MS } from "@shared/workUpdate";
import type { ComputerBehindError, ContractChangeName } from "../connection/contractChanges";
import { LOCAL_MACHINE_ID } from "../session/session";
import { UpdateStops, type UpdateStopsOutcome } from "../session/updateStops";
import { QUIT_SETTLE_MS, type TaskRuntime } from "./crewRuntime";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";
import type { RestartWatch } from "./restartWatch";

/**
 * How a save for this computer's own update ended (`saveForUpdate`):
 * `let-go` once it passed its limit (`UPDATE_SAVE_LIMIT_MS`).
 */
export type UpdateSaveOutcome = UpdateStopsOutcome;
/**
 * How a computer's pause for its update ended (`pauseForUpdate`); its limit
 * is counted by the update that asked it (`Computers.saveWork`).
 */
type PauseOutcome = "saved" | "withdrawn";

/** One turn this computer's own update stops (`stopForUpdate`). */
type UpdateTurn = {
  task: TaskRuntime;
  /** The lane row that carries it on. */
  row: number;
  /** How many calls it runs that the stop waits for. */
  running: number;
};

/**
 * What a computer that runs work does itself to save its crew's work before
 * its home updates it (`work-update-saving.md`; docs/helper.md, "Saving its
 * work before an update").
 */
export type SaveThere = {
  /**
   * Its turns stop safely there; resolves once each stopped turn's end is
   * here, naming the tasks whose turn it stopped. Rejects once `signal`
   * aborts, or when the computer could not be asked or did not come back.
   */
  save(signal: AbortSignal): Promise<{ stopped: string[] }>;
  /**
   * Lets the save there go, naming the tasks whose turn it stopped and those
   * whose stop it withdrew, whose turn goes on there; undefined when it
   * could not be asked.
   */
  release(): Promise<{ stopped: string[]; withdrawn: string[] } | undefined>;
};

/** A computer that runs work while its home updates it (`pauseForUpdate`). */
type RemoteUpdate = {
  computer: string;
  /** The home restarts it rather than updating it (`Computers.restartingOf`). */
  restart: boolean;
  /** It saves its own crew's work, and is let go after (`resumeAfterUpdate`). */
  there: SaveThere | undefined;
  /** Each task whose turn there the update holds, with the lane row that carries it on. */
  turns: Map<string, { task: TaskRuntime; row: number }>;
  /** Tells the update which tasks' running turns there it waits for now. */
  report: () => void;
  /** The pause under way, which a second ask joins. */
  saving: Promise<PauseOutcome>;
};

/** This computer's own update while it saves the crew's work (`saveForUpdate`). */
type LocalUpdate = {
  /** Each task's latest turn the update stops. */
  turns: Map<string, UpdateTurn>;
  /** Each turn's stop, and the wait for them all. */
  stops: UpdateStops;
  /** Tells the update which tasks' running work it waits for now. */
  report: () => void;
  /** Every turn here has stopped: the copy may be replaced. */
  saved: boolean;
  /** Update now: each turn it stops is cut at once, rather than waited for. */
  now: boolean;
  /** The save under way, which a second ask joins. */
  saving: Promise<UpdateSaveOutcome>;
};

/** A paused task's timeline line while this computer is updated. */
const UPDATE_PAUSE_NOTE = "paused while Infinitary is updated";

/**
 * The feed's one line for a turn an update paused: another computer's
 * update names that computer, and this computer's own names none, since
 * its pause carries no computer (INF-3060 finding 6: it read "undefined").
 * A computer that must be updated before it takes the turn (`behind`)
 * says so: no update may be under way yet.
 */
export function updatePauseLine(
  title: string,
  computer: string | undefined,
  behind?: boolean,
  restart?: boolean,
): string {
  if (computer === undefined)
    return `${title} paused while Infinitary is updated. It carries on after the update.`;
  if (behind)
    return `${title} waits for Infinitary on ${computer} to be updated. It carries on once ${computer} is.`;
  return `${title} paused while Infinitary on ${computer} is ${restart ? "restarted" : "updated"}. It carries on once ${computer} is back.`;
}

/** What the crew's updates reach of the supervisor beyond its options. */
export type CrewUpdatesHost = {
  now(): number;
  /** The crew a restart or an update cut, watched until each carries on. */
  readonly restarts: RestartWatch;
  /** The app is quitting: nothing is paused, saved or carried on now. */
  disposed(): boolean;
  /** Every crewmate open here now. */
  runtimes(): Iterable<TaskRuntime>;
  /** Where a task's crewmate runs: the computer that runs work its record names, or this Mac. */
  machineOf(taskId: string): string;
  /** Resolves once the task's running turn here has ended, at once when none runs. */
  untilTurnOver(task: TaskRuntime): Promise<void>;
  /** Deliver what is due on a task's lane now. */
  sweepTaskLane(taskId: string, now: number): Promise<void>;
  /** Run the ready sweep now. */
  sweepGates(now: number): Promise<void>;
  broadcastCrewCounts(): void;
};

/**
 * The crew's side of an update (docs/helper.md, "Updated by its home";
 * docs/alpha.md, "Saving work before an update"): a computer that runs
 * work pauses its crewmates while its home updates it, and this computer
 * saves its own crew's work before its copy is replaced, then carries on.
 */
export class CrewUpdates {
  /**
   * The computers being updated now, each by its device id: their
   * crewmates wait as for a computer out of reach (`outOfReach`) until the
   * update is over and the computer is back and caught up.
   */
  private readonly updating = new Map<string, RemoteUpdate>();
  /**
   * Computers whose last update is over while this Mac still lets their own
   * save go (`letGoThere`): the next update of one waits for that answer, so
   * a turn that save held is cut, not taken for a pause already asked.
   */
  private readonly releasing = new Map<string, Promise<void>>();
  /**
   * This computer's own update while it saves its crew's work and until
   * the copy is replaced or the update is let go (`saveForUpdate`): no
   * turn here starts, and each one running stops where nothing is lost.
   */
  private localUpdate: LocalUpdate | undefined;

  /**
   * The tasks whose turn their computer refused until it is updated
   * (`waitForUpdateThere`), each with the computer and the change it lacks.
   */
  private readonly behind = new Map<string, { deviceId: string; change: ContractChangeName }>();

  constructor(
    private readonly options: Pick<
      CrewSupervisorOptions,
      "inbox" | "machines" | "tasks" | "recallUpdateCard" | "restartingOf"
    >,
    private readonly host: CrewUpdatesHost,
  ) {}

  /** A computer that runs work is being updated now (`pauseForUpdate`). */
  isUpdating(deviceId: string): boolean {
    return this.updating.has(deviceId);
  }

  /**
   * A computer that saves its own work (`there`) came back in reach: unless
   * this Mac is updating it now, a save there for an update this Mac no
   * longer follows is let go, so the carry-on turn it would refuse runs
   * (docs/devices.md, "Saving work before an update"). A turn the let-go
   * did not name stopped goes on there - its stop withdrawn, or a save it
   * never got - so its pause and its lane rows go, as `letGoThere` takes
   * them. That computer names a turn its save stopped until a turn starts
   * in that task there again, even after it restarted or let the save go
   * by itself, so such a turn keeps both.
   */
  async letGoReturned(deviceId: string, there: SaveThere | undefined): Promise<void> {
    if (this.isUpdating(deviceId)) return;
    // The answer speaks only for rows written before it was asked: a turn an
    // Update now cut while it was on its way keeps its own row and carries on.
    const later = new Set<number>();
    const stop = this.options.inbox.onEnqueue((row) => later.add(row.id));
    const watches = new Map(
      [...this.host.restarts.observed()].map((id) => [id, this.host.restarts.watchOf(id)]),
    );
    let answer: Awaited<ReturnType<SaveThere["release"]>> | undefined;
    try {
      answer = await there?.release();
    } finally {
      stop();
    }
    if (!answer) return;
    const rowsOf = (taskId: string) =>
      this.options.inbox
        .allFor(taskId)
        .filter(
          ({ id, facts }) =>
            !later.has(id) &&
            facts?.kind === "turn-resumed" &&
            facts.stopped === "update" &&
            facts.computer !== undefined,
        )
        .map((row) => row.id);
    const runtimes = new Map([...this.host.runtimes()].map((task) => [task.id, task]));
    const held = [...runtimes.values()].filter((task) => {
      const row = task.turn.pause?.row;
      return row !== undefined && rowsOf(task.id).includes(row);
    });
    for (const taskId of new Set([...answer.withdrawn, ...held.map((task) => task.id)])) {
      if (answer.stopped.includes(taskId) || this.host.machineOf(taskId) !== deviceId) continue;
      const rows = rowsOf(taskId);
      const task = runtimes.get(taskId);
      const row = task?.turn.pause?.row;
      if (row !== undefined && rows.includes(row)) task?.turn.takePause();
      this.options.inbox.withdraw(rows);
      // A turn cut since is watched anew by that newer update, which carries it on,
      // even after its turn ended and its pause went: only the watch the answer speaks for goes.
      const watch = watches.get(taskId);
      if (watch) this.host.restarts.forget(taskId, watch);
    }
  }

  /** This computer's own update is saving its crew's work, or saved it and has not replaced the copy. */
  updatingHere(): boolean {
    return this.localUpdate !== undefined;
  }

  /** Every turn this computer's own update stopped has ended: the copy may be replaced. */
  savedHere(): boolean {
    return this.localUpdate?.saved === true;
  }

  /**
   * This computer is being updated and the task's turns run here
   * (`saveForUpdate`): nothing starts a turn for it until the update is
   * over, and what it is sent waits on its lane in order.
   */
  heldForUpdate(taskId: string): boolean {
    return this.localUpdate !== undefined && this.host.machineOf(taskId) === LOCAL_MACHINE_ID;
  }

  /**
   * The task's computer refused its turn until it is updated
   * (`ComputerBehindError`; docs/helper.md, "Waiting for its update"): the
   * turn ends as a pause that never reached its model, so its words go
   * again, and its lane waits (`waitsForUpdateThere`) until the computer
   * lists the change. The task stays open, and nobody is woken: there is
   * nothing to act on but the update, which that computer's one Update card
   * asks the captain for. The first task to wait on that computer brings the
   * card back, even after Not now; the tasks that wait beside it raise no
   * second one.
   */
  waitForUpdateThere(task: TaskRuntime, behind: ComputerBehindError): void {
    const computer = this.options.machines?.nameOf(behind.deviceId) ?? behind.deviceId;
    const first = ![...this.behind.keys()].some(
      (taskId) =>
        this.behind.get(taskId)?.deviceId === behind.deviceId && this.waitsForUpdateThere(taskId),
    );
    this.behind.set(task.id, { deviceId: behind.deviceId, change: behind.change });
    if (first) this.options.recallUpdateCard?.(behind.deviceId);
    task.turn.hold({ computer, unstarted: true, behind: true });
    task.lastTurnError ??= behind.message;
    this.host.restarts.recordRestartOutcome(
      task.id,
      "waiting",
      `Infinitary on ${computer} must be updated first`,
    );
    this.options.tasks.note(task.id, `waits for Infinitary on ${computer} to be updated`, {
      news: true,
    });
  }

  /**
   * The task waits for its computer's update (`waitForUpdateThere`): true
   * until that computer, connected, lists the change it lacked. A task that
   * moved to another computer, or closed, waits no more.
   */
  waitsForUpdateThere(taskId: string): boolean {
    const behind = this.behind.get(taskId);
    if (!behind) return false;
    const record = this.options.tasks.get(taskId);
    const machines = this.options.machines;
    if (
      record?.status !== "active" ||
      record.deviceId !== behind.deviceId ||
      !machines?.listsChange ||
      machines.listsChange(behind.deviceId, behind.change)
    ) {
      this.behind.delete(taskId);
      return false;
    }
    return true;
  }

  /**
   * Each task whose running turn here this computer's own update would stop
   * now, by its title: what a view confirms an update against
   * (`src/shared/homeUpdate.ts`). Turns on other computers go on there.
   */
  wouldStopHere(): string[] {
    return [...this.host.runtimes()]
      .filter((task) => task.turn.running && this.host.machineOf(task.id) === LOCAL_MACHINE_ID)
      .map((task) => task.title);
  }

  /** A turn began while its computer is being updated: it stops too. */
  turnBegan(task: TaskRuntime): void {
    const update = this.updating.get(this.host.machineOf(task.id));
    if (update?.there) this.holdTurn(task, update);
    else if (update) void this.pauseTurn(task, update);
    if (this.localUpdate && this.heldForUpdate(task.id)) this.stopForUpdate(task, this.localUpdate);
  }

  /**
   * The computer is about to be updated (docs/helper.md, "Updated by its
   * home"): nothing is handed to its crew until the update is over and the
   * computer is back and caught up (`outOfReach`), and each crewmate turn
   * running there stops, as a pause and never a failure, with a lane row
   * that carries it on after.
   *
   * A computer that saves its own work (`there`; docs/helper.md, "Saving
   * its work before an update") stops each turn where nothing is lost and
   * decides when it is saved: this resolves `saved` once it says so, with
   * every stopped turn's end here, telling `waiting` meanwhile which tasks'
   * turns there it waits for. Aborting `signal` first lets the update go
   * (Update later) and resolves `withdrawn`; `resumeAfterUpdate` then lets
   * the computer go. Any other computer's turns are cut, and the update
   * waits at most `QUIT_SETTLE_MS` for them to end there. A second ask
   * joins the first; one after an update whose save there is still being
   * let go starts once it is, and resolves `withdrawn` with nothing paused
   * when `signal` aborts first, or `saved` when `caughtUp` reads true then.
   */
  pauseForUpdate(
    deviceId: string,
    options: {
      signal?: AbortSignal;
      waiting?: (tasks: string[]) => void;
      there?: SaveThere;
      caughtUp?: () => boolean;
    } = {},
  ): Promise<PauseOutcome> {
    const known = this.updating.get(deviceId);
    if (known) return known.saving;
    if (this.host.disposed()) return Promise.resolve("saved");
    const releasing = this.releasing.get(deviceId);
    if (releasing) {
      // The save's limit or Update later ends this wait too: then nothing is paused or cut.
      const { signal } = options;
      const ended = new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return Promise.race([releasing, ended]).then(() =>
        signal?.aborted
          ? "withdrawn"
          : options.caughtUp?.()
            ? "saved"
            : this.pauseForUpdate(deviceId, options),
      );
    }
    const computer = this.options.machines?.nameOf(deviceId) ?? deviceId;
    const turns = new Map<string, { task: TaskRuntime; row: number }>();
    const update: RemoteUpdate = {
      computer,
      restart: this.options.restartingOf?.(deviceId) === true,
      there: options.there,
      turns,
      report: () =>
        options.waiting?.(
          [...turns.values()].filter(({ task }) => task.turn.running).map(({ task }) => task.title),
        ),
      saving: Promise.resolve("saved"),
    };
    this.updating.set(deviceId, update);
    const running = [...this.host.runtimes()].filter(
      (task) => task.turn.running && this.host.machineOf(task.id) === deviceId,
    );
    if (options.there) {
      for (const task of running) this.holdTurn(task, update);
      update.saving = this.saveThere(update, options.there, options.signal);
    } else if (running.length > 0) {
      const stopping = running.map((task) => this.pauseTurn(task, update));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, QUIT_SETTLE_MS);
      });
      update.saving = Promise.race([Promise.all(stopping), bound])
        .finally(() => clearTimeout(timer))
        .then(() => "saved" as const);
    }
    return update.saving;
  }

  /**
   * Waits for the computer to save its own crew's work, without a bound:
   * it decides when it is saved. Update later (`signal`) stops waiting.
   */
  private async saveThere(
    update: RemoteUpdate,
    there: SaveThere,
    signal = new AbortController().signal,
  ): Promise<PauseOutcome> {
    update.report();
    try {
      await there.save(signal);
      if (signal.aborted) return "withdrawn";
      update.report();
      return "saved";
    } catch (caught) {
      if (signal.aborted) return "withdrawn";
      throw caught;
    }
  }

  /**
   * One crewmate's turn there is held for its computer's update, which
   * stops it there where nothing is lost: a lane row says why for the turn
   * that carries it on, and its end is a pause (`turnComplete`) - one that
   * kept what it read, unless the computer quit first or stopped it before
   * its model took it. No interrupt is recorded, so a kept merge approval stands.
   * A later turn of a task whose earlier one the update already stopped is
   * held too, carried on by that one's row.
   */
  private holdTurn(task: TaskRuntime, update: RemoteUpdate): void {
    if (task.turn.pause || task.turn.closing || !task.session) return;
    const kept = this.undelivered(update.turns.get(task.id)?.row);
    const row =
      kept ??
      this.options.inbox.enqueue(task.id, {
        facts: { kind: "turn-resumed", stopped: "update", computer: update.computer },
      });
    task.turn.hold({
      computer: update.computer,
      row,
      ...(update.restart ? { restart: true } : {}),
    });
    if (kept === undefined) this.notePaused(task, update);
    update.turns.set(task.id, { task, row });
    void this.host.untilTurnOver(task).then(() => update.report());
  }

  /**
   * The update is over, whatever came of it: the computer's crew carries
   * on, each paused crewmate with the lane row its pause left - once the
   * computer is back and caught up (`placedCaughtUp`), or now when it
   * never stopped. A computer that saved its own work is let go first, so
   * a turn it did not stop goes on as if never asked.
   */
  resumeAfterUpdate(deviceId: string): void {
    const update = this.updating.get(deviceId);
    if (!update) return;
    this.updating.delete(deviceId);
    if (this.host.disposed()) return;
    if (!update.there) {
      this.carryOn(deviceId);
      return;
    }
    const released: Promise<void> = this.letGoThere(update, update.there)
      .catch((caught: unknown) => {
        console.warn("[crew] a computer's saved work could not be let go:", caught);
      })
      .finally(() => {
        if (this.releasing.get(deviceId) === released) this.releasing.delete(deviceId);
        this.carryOn(deviceId);
      });
    this.releasing.set(deviceId, released);
  }

  /**
   * Lets the computer's save go there: a held turn it did not stop still
   * runs there, so its pause and its lane row go. One it could not be
   * asked about keeps both, and is carried on.
   */
  private async letGoThere(update: RemoteUpdate, there: SaveThere): Promise<void> {
    const answer = await there.release();
    if (!answer) return;
    for (const { task, row } of update.turns.values()) {
      if (answer.stopped.includes(task.id) || task.turn.pause?.row !== row) continue;
      task.turn.takePause();
      this.options.inbox.withdraw([row]);
      this.host.restarts.forget(task.id);
    }
  }

  /** What waited on the computer's lanes goes now, in order. */
  private carryOn(deviceId: string): void {
    if (this.host.disposed()) return;
    const now = this.host.now();
    for (const taskId of this.options.inbox.recipientsWithRows())
      if (this.host.machineOf(taskId) === deviceId) void this.host.sweepTaskLane(taskId, now);
    void this.host.sweepGates(now);
    this.host.broadcastCrewCounts();
  }

  /**
   * One crewmate's turn stops for its computer's update: a lane row says
   * why, for the turn that carries it on, and the turn's end there is a
   * pause (`turnComplete`). No interrupt is recorded, so a kept merge
   * approval stands.
   */
  private async pauseTurn(task: TaskRuntime, update: RemoteUpdate): Promise<void> {
    if (task.turn.pause || task.turn.closing || !task.session) return;
    const { computer } = update;
    const row = this.options.inbox.enqueue(task.id, {
      facts: { kind: "turn-resumed", stopped: "update", computer },
    });
    task.turn.hold({ computer, row, ...(update.restart ? { restart: true } : {}) });
    this.notePaused(task, update);
    try {
      await task.session.abort();
    } catch (caught) {
      // Its end comes with the update instead, and is read as the pause.
      console.warn("[crew] a paused turn could not be stopped:", caught);
    }
  }

  /** The lane row, while no turn was handed it yet. */
  private undelivered(row: number | undefined): number | undefined {
    return row !== undefined && this.options.inbox.get(row)?.deliveredAt === null ? row : undefined;
  }

  /** A task paused for its computer's update: its restart record waits, and its timeline says why. */
  private notePaused(task: TaskRuntime, { computer, restart }: RemoteUpdate): void {
    const done = restart ? "restarted" : "updated";
    this.host.restarts.observe(task.id);
    this.host.restarts.recordRestartOutcome(
      task.id,
      "waiting",
      `Infinitary on ${computer} is being ${done}`,
    );
    this.options.tasks.note(task.id, `paused while Infinitary on ${computer} is ${done}`, {
      news: true,
    });
  }

  /**
   * This computer's own copy is about to be replaced (docs/alpha.md,
   * "Saving work before an update"). No new turn starts here and what the
   * crew is sent waits on its lanes in order (`heldForUpdate`); each turn
   * running here stops where nothing is lost - the calls it runs finish and
   * keep their results, the ones it would start are refused and say so,
   * and then the turn is cut, with a lane row that carries it on after the
   * restart. Resolves `saved` once every turn here has stopped, telling
   * `waiting` meanwhile which tasks' running work it waits for. Aborting
   * `signal` lets the update go (`releaseUpdate`) and resolves `withdrawn`;
   * a save still waiting `limitMs` after it began lets the update go the
   * same way and resolves `let-go`. With `now` (Update now, offered once a
   * save let its update go) each turn it stops is cut at once instead, and
   * the save waits at most `QUIT_SETTLE_MS` for them to end, as a quit does,
   * then resolves `saved` with their rows kept. A second ask joins the
   * first. Turns on other computers go on there, and an idle or paused task
   * is left as it is.
   */
  saveForUpdate(
    options: {
      signal?: AbortSignal;
      waiting?: (tasks: string[]) => void;
      now?: boolean;
      limitMs?: number;
    } = {},
  ): Promise<UpdateSaveOutcome> {
    if (this.localUpdate) return this.localUpdate.saving;
    if (this.host.disposed()) return Promise.resolve("saved");
    const turns = new Map<string, UpdateTurn>();
    const report = () =>
      options.waiting?.(
        [...turns.values()].filter((turn) => turn.running > 0).map((turn) => turn.task.title),
      );
    const update: LocalUpdate = {
      turns,
      stops: new UpdateStops(),
      report,
      saved: false,
      now: options.now === true,
      saving: Promise.resolve("saved"),
    };
    this.localUpdate = update;
    for (const task of [...this.host.runtimes()])
      if (task.turn.running && this.heldForUpdate(task.id)) this.stopForUpdate(task, update);
    // Update now waits only as a quit does, for a cut call that outlives its abort.
    update.saving = update.now
      ? this.saveTurns(update, options.signal, QUIT_SETTLE_MS, "saved")
      : this.saveTurns(update, options.signal, options.limitMs ?? UPDATE_SAVE_LIMIT_MS, "let-go");
    return update.saving;
  }

  /**
   * Waits for every turn the update stops, including one that began
   * meanwhile, for at most `limitMs` from now: a command that waits on
   * something that never comes, such as checks a conflicted branch never
   * runs, would otherwise hold the update, and every task here behind it.
   * `atLimit` is how the save ends then: `let-go`, or `saved` for Update now,
   * whose cut turns keep their lane rows.
   */
  private async saveTurns(
    update: LocalUpdate,
    signal: AbortSignal | undefined,
    limitMs: number,
    atLimit: "let-go" | "saved",
  ): Promise<UpdateSaveOutcome> {
    const outcome = await update.stops.settle({
      current: () => this.localUpdate === update,
      signal,
      limitMs,
      atLimit,
    });
    if (outcome !== "saved") {
      if (this.localUpdate === update) this.releaseUpdate();
      return outcome;
    }
    update.saved = true;
    update.report();
    return "saved";
  }

  /**
   * Update now: the turn is cut, as a quit cuts it, and its stop ends
   * `stopped`, so the lane row it already has carries it on after the restart.
   */
  private cutTurn(task: TaskRuntime): void {
    task.session?.abort().catch((caught: unknown) => {
      // Its end comes with the update instead, and is read as the pause.
      console.warn("[crew] a turn the update cut could not be stopped:", caught);
    });
  }

  /**
   * One crewmate's turn here stops for this computer's update: a lane row
   * says why for the turn that carries it on, and its end is a pause
   * (`turnComplete`). A session that cannot hold its calls is cut. A later
   * turn of a task whose earlier one the update already stopped stops too,
   * carried on by that one's row.
   */
  private stopForUpdate(task: TaskRuntime, update: LocalUpdate): void {
    const session = task.session;
    const earlier = update.turns.get(task.id)?.row;
    if (
      (earlier !== undefined && task.turn.pause?.row === earlier) ||
      task.turn.closing ||
      !session
    )
      return;
    const kept = this.undelivered(earlier);
    const row =
      kept ??
      this.options.inbox.enqueue(task.id, { facts: { kind: "turn-resumed", stopped: "update" } });
    task.turn.hold({ row });
    this.host.restarts.observe(task.id);
    this.host.restarts.recordRestartOutcome(task.id, "waiting", "Infinitary is being updated");
    if (kept === undefined) this.options.tasks.note(task.id, UPDATE_PAUSE_NOTE, { news: true });
    const turn: UpdateTurn = { task, row, running: 0 };
    const stopped = update.stops.stop(session, {
      waiting: (calls) => {
        turn.running = calls.length;
        update.report();
      },
      // Its end comes with the update instead, and is read as the pause.
      failed: (caught) => console.warn("[crew] a paused turn could not be stopped:", caught),
    });
    const ended = stopped.then((outcome) => {
      turn.running = 0;
      if (outcome === "stopped") return this.host.untilTurnOver(task);
      // Let go before it was cut: the turn goes on as if never asked. A
      // row an earlier stopped turn carries on with stays, with its pause.
      if (kept === undefined && task.turn.pause?.row === row) {
        task.turn.takePause();
        this.options.inbox.withdraw([row]);
        this.host.restarts.forget(task.id);
      }
    });
    update.turns.set(task.id, turn);
    update.stops.add(task.id, ended);
    update.report();
    if (update.now && session.stopSafely) this.cutTurn(task);
  }

  /**
   * This computer's update was let go, or did not replace the copy
   * (docs/alpha.md, "Saving work before an update"): a turn still stopping
   * goes on as if never asked, one that stopped carries on from its lane
   * row, and what waited on the lanes goes now, in order.
   */
  releaseUpdate(): void {
    const update = this.localUpdate;
    if (!update) return;
    this.localUpdate = undefined;
    update.stops.withdraw.abort();
    if (this.host.disposed()) return;
    const now = this.host.now();
    for (const taskId of this.options.inbox.recipientsWithRows())
      if (this.host.machineOf(taskId) === LOCAL_MACHINE_ID)
        void this.host.sweepTaskLane(taskId, now);
    void this.host.sweepGates(now);
    this.host.broadcastCrewCounts();
  }

  /**
   * The tasks whose turn this computer's own update stopped and which have
   * not started again, by title: the update's Resuming work.
   */
  resumingAfterUpdate(): string[] {
    return this.resumingByComputer().get(LOCAL_MACHINE_ID) ?? [];
  }

  /**
   * The tasks whose turn an update stopped and which have not started
   * again, by title, under the computer that update was of - this
   * computer's own under `LOCAL_MACHINE_ID` - read once for every
   * computer's Resuming work.
   */
  resumingByComputer(): Map<string, string[]> {
    const byComputer = new Map<string, string[]>();
    for (const taskId of this.options.inbox.recipientsWithRows()) {
      const on = new Set<string>();
      for (const row of this.options.inbox.allFor(taskId))
        if (
          row.deliveredAt === null &&
          row.facts?.kind === "turn-resumed" &&
          row.facts.stopped === "update"
        )
          on.add(row.facts.computer === undefined ? LOCAL_MACHINE_ID : this.host.machineOf(taskId));
      const title = on.size > 0 ? this.options.tasks.get(taskId)?.title : undefined;
      if (title)
        for (const computer of on)
          byComputer.set(computer, [...(byComputer.get(computer) ?? []), title]);
    }
    return byComputer;
  }
}
