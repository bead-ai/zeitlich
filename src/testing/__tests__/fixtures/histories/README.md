# Retired patch replay histories

Captured from `93dcea6af` using a real Temporal server and worker, with scripted
model, thread, sandbox, and tool IO.

- `tool-usage`: a successful parent and child.
- `max-turns`: a session returns a failed max-turn outcome.
- `child-max-turns`: a foreground child returns partial findings at its limit.
- `background-max-turns`: the same child settles through a background wait.
- `throw-max-turns`: run completion after a failed max-turn outcome.
- `file-changes`: a virtual file write and its file-change notice.

The `-child` files hold the corresponding child histories. Replay checks complete
histories and every workflow-task-started prefix, including pending activities.
These fixtures contain deprecated session-outcome markers; `file-changes` also
contains the deprecated file-change marker. Parent histories retain the old
child capability field. Replay must tolerate both after their removal from code.
Histories with active, non-deprecated markers are no longer supported.

Histories are gzip-compressed JSON. Use `gzip -dc <file.json.gz>` to inspect them.
