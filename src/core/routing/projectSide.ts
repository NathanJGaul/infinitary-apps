import type { ProjectRun, TaskRecord } from "../storage/taskRecordTypes";
import type { PlanSide } from "./accountPolicy";

/** The slice of the task record a project's plan side is read from. */
export type ProjectTasks = {
  get(id: string): Pick<TaskRecord, "id" | "projectId"> | undefined;
  /** The project's tasks that ran on an account or another computer (`TaskService.ranInProject`). */
  ranInProject(projectId: string): ProjectRun[];
  onChange(listener: () => void): () => void;
};

/**
 * Each project's runs newest first, read once per project and kept until a
 * task changes. Only the asking task's project is read, never every task:
 * a start on another computer asks twice, each after a task write, and
 * listing every task of a long record held the main thread up to 1.4 s.
 */
function newestRuns(tasks: ProjectTasks): (projectId: string) => ProjectRun[] {
  const kept = new Map<string, ProjectRun[]>();
  tasks.onChange(() => kept.clear());
  return (projectId) => {
    const known = kept.get(projectId);
    if (known) return known;
    const at = (task: ProjectRun) => task.startedAt ?? task.createdAt;
    const runs = tasks.ranInProject(projectId).sort((a, b) => at(b) - at(a));
    kept.set(projectId, runs);
    return runs;
  };
}

/** The account a project's run bound, wherever it ran, with its provider and plan side. */
export type RunAccount = {
  /** The home's own account id, or a computer that runs work's account by its key (`accountKey`). */
  account: string;
  providerId: string;
  /** Undefined while its client has not said. */
  side: PlanSide | undefined;
};

/**
 * The one reader of a project's plan side, for every computer
 * (docs/claude-client.md, "Work and personal plans"): the account the
 * project's most recent other task of this provider bound, here or on a
 * computer that runs work, among those whose client said which side its
 * plan is on, with that side. `accountOf` reads a run's account where it
 * ran, live, since a sign-in can learn its side. Routing asks once per
 * model of every evaluation, so each project's runs are read once and kept
 * until a task changes.
 */
export function projectSides(
  tasks: ProjectTasks,
  accountOf: (run: ProjectRun) => RunAccount | undefined,
): (taskId: string, piProviderId: string) => (RunAccount & { side: PlanSide }) | undefined {
  const runs = newestRuns(tasks);
  return (taskId, piProviderId) => {
    const task = tasks.get(taskId);
    if (!task) return undefined;
    for (const other of runs(task.projectId)) {
      if (other.id === taskId) continue;
      const bound = accountOf(other);
      if (bound?.providerId === piProviderId && bound.side) return { ...bound, side: bound.side };
    }
    return undefined;
  };
}

/**
 * Work held on its level's allowance (a `quota-reset` gate) before it
 * started, here or on a computer that runs work, which `waitsApartOn` says
 * waits because the plan side it keeps to, which `fromAccountId` is on, has
 * no room (docs/claude-client.md, "Work and personal plans"): the work the
 * switch card offers to move across.
 */
export function waitingApart<T extends Pick<TaskRecord, "id" | "startedAt" | "gate">>(
  open: readonly T[],
  waitsApartOn: (taskId: string, fromAccountId: string) => boolean,
  fromAccountId: string,
): T[] {
  return open.filter(
    (record) =>
      !record.startedAt &&
      record.gate?.kind === "quota-reset" &&
      waitsApartOn(record.id, fromAccountId),
  );
}
