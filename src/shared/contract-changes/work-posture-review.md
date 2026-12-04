# A task's work posture names the review its host requires

A task's work posture (`WorkPosture`, `src/shared/workPosture.ts`) may carry an optional `review`: `{ state: "required" | "changes", who? }`, while a kept merge waits on a review the pull request's host requires.
`who` names the reviewers by their handles, and is absent when the host names no one.
A side without the change ignores the field and reads the posture's `outside`, which names the same reviewers, so it still shows the task waiting on them.
