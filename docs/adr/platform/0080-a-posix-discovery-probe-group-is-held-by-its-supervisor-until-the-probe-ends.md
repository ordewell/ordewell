---
status: accepted
---

# 0080 — A POSIX discovery probe's group is held by its supervisor until the probe ends

## Problem

A discovery probe (`discoveryExec`, used by `ModelDiscovery` and
`RunnerInstallation`) runs one shell command. On POSIX the shell led a process
group of its own, and a timeout, a cancellation (`dispose()`), an output
overflow or the host's normal exit sent `SIGKILL` to that group while the
shell was alive. Three cases were left (#244):

1. **The leader exits first.** A descendant still in the group keeps the
   probe's pipes open, so the probe times out, and then nothing is signalled:
   once the host has reaped the shell, the group's ID no longer proves whose
   group it is, and an emptied group's ID can be recycled.
2. **A descendant leaves the group** (`setsid`, Node's `detached`). No group
   signal reaches it.
3. **The host dies** by `SIGKILL` or a crash. The exit hook never runs.

The fix must never signal a PID or a group without proof that it is still the
probe's, and never find a process by name, command line or a parent-PID scan.
[ADR-0078](0078-a-windows-discovery-probe-runs-in-a-kill-on-close-job-its-supervisor-owns.md)
settles the same question on Windows.

## Decision

**Every POSIX discovery probe runs under a supervisor shell that leads the
probe's process group and stays alive until the host ends that group. The
command runs as its child. A second group member, the watcher, waits on a pipe
only the host holds and ends its own group when that pipe closes. The host
signals the group only while it has not reaped the supervisor, and nothing
signals a process that has left the group.**

- **The supervisor** is `/bin/sh -c SUPERVISOR` (`posixProbeSupervisor.ts`),
  spawned `detached`, so it is the leader of a new session and group. The host
  gives it a fourth stdio pipe, fd 3. It starts the watcher, runs the command
  as `/bin/sh -c "<command>"` with fd 3 closed and the host's stdin passed on
  (an asynchronous list would otherwise get `/dev/null`), waits for it, writes
  its exit status to fd 3, and waits again, for the watcher, which never ends
  by itself.
- **Proof of ownership.** A process's PID, and so its group's ID, cannot be
  reused until its parent reaps it. The supervisor is the host's own child, and
  Node reaps it only in the event loop, before `'exit'` is reported. So while
  the host has seen no exit for it, `kill(-pgid)` reaches exactly the
  supervisor's group. The watcher needs no proof: `kill 0` is a member
  signalling its own group.
- **Leader exits first (case 1): solved, Linux and macOS.** The command's exit
  no longer ends the group's leader. When its status arrives on fd 3, the host
  ends the group, and anything the command left in it goes too, whether it
  held the pipes or not. Then the output already written is read to the end, and
  the probe answers with the command's exit status. As on Windows, **a probe
  that answers and leaves a child in its group loses that child.** A probe that
  times out, is cancelled or overflows ends the group the same way.
- **A descendant leaves the group (case 2): not handled, Linux and macOS.** It
  is never signalled, and nothing finds it. If it holds the probe's pipes, the
  probe waits until its timeout, then unreferences them and does not wait
  again. If it has let go of them, the probe answers and it keeps running.
- **The host dies (case 3): solved for the group, Linux and macOS.** The kernel
  closes the host's end of fd 3, the watcher's `read` returns, and it sends
  `SIGKILL` to its own group. The normal exit path still runs the exit hook,
  which ends each group in flight directly. A descendant that left the group
  survives this too.
- **The supervisor is killed by someone else.** The host then reaps it, holds
  no proof, and signals nothing. The watcher is still a member: when the probe
  ends, the host closes fd 3 and the watcher ends the group. Only if the
  watcher is also killed from outside does the rest of the group survive.
- **What the command sees.** It runs under `/bin/sh -c`, as `exec` ran it,
  with the same environment, stdin, stdout and stderr. A command ended by a
  signal reports the shell's `128 + n` as its exit code, with `signal` null.

## Testing decisions

The seam is `discoveryExec`, with real processes, on Linux and macOS, skipped
on Windows (ADR-0078 has its own). The fixture is a Node script that starts one
child in the group, holding stdout, and one that calls `setsid`, and writes
their PIDs. Every fixture process ends on its own, a test only asks whether a
PID is alive, and a bystander the probe did not start must survive every case.
The cases are a leader that exits first, a timeout, a cancellation, an
overflow, a host that exits and a host killed outright. The host is a Node
process of its own that loads `posixProbeSupervisor.ts` with its types
stripped. A probe whose supervisor is killed from outside pins that the host
then sends no group signal at all. The escaped child is asserted alive: that
is the limit above, and a change to it should change this ADR.

## Out of scope

- A descendant that leaves the group (case 2), above.
- Stopping a runner stays with `killTree` and its process groups
  ([ADR-0010](0010-windows-support.md)), where a group whose leader has exited
  is asked for members before each signal and the residual risk is accepted.

## Considered options

- **Keep the shell as leader and skip the signal once it has exited.** The
  design until 2026-12-02. Dropped: case 1 timed out and left the descendant
  running.
- **Ask the group for members (`kill(-pgid, 0)`), then signal**, as `killTree`
  does for runners. Rejected for probes: it narrows the race with a recycled ID
  but does not close it, and the supervisor closes it at the cost of one more
  shell.
- **A Linux child subreaper (`PR_SET_CHILD_SUBREAPER`) or `PR_SET_PDEATHSIG`.**
  Rejected: neither is reachable from Node without a native addon or a helper
  binary to build and ship per architecture. `PDEATHSIG` covers only the
  process that sets it, and is cleared in its children. A subreaper would
  inherit an escaped descendant, but finding it still means walking PIDs.
- **Linux cgroups** (a delegated cgroup v2 or a `systemd-run --user --scope`).
  Rejected: they need systemd or a delegated hierarchy, which containers and
  many CI hosts lack, and every probe would pay for a transient unit.
- **A Linux PID namespace (`unshare --pid --fork`)**, where the namespace's
  init dying ends every member, escaped or not. Rejected: unprivileged user
  namespaces are disabled or restricted on common distributions, so it would
  need a fallback anyway, and macOS has no equivalent.
- **macOS `kqueue` `NOTE_EXIT`, or `NOTE_TRACK` to follow forks.** Rejected:
  `NOTE_EXIT` tells of one PID's exit and gives no ownership of its
  descendants, and `NOTE_TRACK` is not supported on macOS. macOS has no
  subreaper, cgroup or PID namespace, so a descendant that leaves the group
  cannot be followed there with what a Node host can call.

## Consequences

- Each POSIX probe starts two more short-lived shells.
- A probe that leaves a daemon in its group to run on after it answers no
  longer works. A discovery probe has no reason to.
- A descendant that leaves the group outlives the probe on both platforms;
  this ADR and the tests say so.

## History

- 2026-12-02 — accepted (#244).
