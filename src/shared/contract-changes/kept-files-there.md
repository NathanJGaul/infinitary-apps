# Keep a closed task's working files on the computer that runs it

While the person keeps a closed task's working files longer than a week, a computer that runs work keeps them there too (`src/shared/keptFiles.ts`; docs/task-retention.md, "Keeping working files longer").
`inf:session:clean-temp` and `inf:session:clean-files` take an optional `keep`: the task's key, title and close, when the chosen time ends (null for until removed), the home's clock, the person's last Remove (`keptBy`) and the files from outside the ledger names (`outside`).
With a `keep`, the computer moves what the order would delete into its own `kept-files/<task key>/` folder beside a note, after deleting the named files from outside, the long tool answers and what the app derives; `clean-temp` answers `removed` with `kept: true`, and `clean-files` adds `keptFiles` and `keptBytes`.
A new order, `inf:computer:kept-files`, asks a computer to delete each task's kept files whose close is at or before `closedBy` or that it kept at or before `keptBy`, both on the home's clock, and answers what stays and what went; the computer deletes kept files on no other clock.
A new request, `inf:retention:kept-files:computers`, reads how many bytes and tasks each computer keeps, this one first, and reaches views.
A home sends `keep` and the new order only to a computer that lists this change; a computer without it gets `clean-temp` at the close as before and `clean-files` only once the chosen time ends.
A computer without the change reads no `keep`, and an older home sends none.
A view without the change never asks the new request, and an older home refuses it, which a newer view shows as the row without its line for each computer.
