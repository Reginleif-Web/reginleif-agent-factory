# Station autostart design

The station is the owner's Windows PC that runs the Telegram hub, the factory and the Claude sessions. The owner's decision: it
comes up after any reboot (a Windows update, a power cut, a remote reboot) with nobody at the PC. Windows signs in by itself, and
the hub, the factory and the Claude sessions start without help. Locking the screen after that sign-in is optional and **off by
the owner's choice** (setting `lockAtBoot`, below): the risk the owner accepts is that whoever is physically at the station after a
reboot gets an unlocked desktop. This spec describes how that works now; the commands are `raf station ...` and
`raf session restore`.

## What runs at boot, in order

1. Windows boots and signs the owner's account in with Sysinternals Autologon's stored credentials (a boot-time sign-in screen
   never appears).
2. At that logon, in parallel, each as the signed-in user with an interactive token and ordinary rights:
   - `RigStationLock` (no delay, priority 4): `raf station lock-at-boot`. Registered only with `lockAtBoot` on (it is off by
     default, so by default there is no such task). It decides and, when it is the boot's own autologon, locks the workstation. It
     starts first on purpose and does the least: two registry reads and one file read before the lock.
   - `telegram-hub`: the hub's own Scheduled Task (not changed here). The task only starts the hub; the hub keeps running after the
     task's own run ended, so the task is `Ready` while the hub is up (see "The hub").
   - `RigFactoryExecutor`: `raf factory start`, the factory's own task from `raf factory install` (`deployment.md`). Not
     changed here; `raf station status` and `install` only report its state.
   - `RigStationRestore` (15 s delay): `raf session restore`. Its first step finishes a pending migration bridge (below), then it
     waits for a hub process to exist and reopens the sessions.
3. With `lockAtBoot` on, the screen is locked within a second or two of the desktop appearing; the other starts run behind the
   lock. With it off (the default) the desktop stays open.

`RigStationLock` (when registered) and `RigStationRestore` run `conhost.exe --headless <raf command>`, so no console window is ever created (a
logon task that starts a console program otherwise shows a window for as long as the program runs). They are registered from
XML by `raf station install` (flags of `schtasks /Create` cannot state a trigger for this user alone, a priority and a delay).
Neither needs administrator rights. `raf install` is not changed: it also runs on servers and development machines, where a
lock at boot is wrong; `raf station setup-autologon` runs `raf station install` as its last step.

## The hub

The hub is `bun.exe ...\plugin\src\hub\main.ts [--always-on]`, started by the Scheduled Task `telegram-hub` at logon. Measured at
the first real reboot after autologon: the hub outlives the task's own run. The task goes back to `Ready` while the hub keeps
running and its parent is gone. So the task's state is no signal of the hub, and `Stop-ScheduledTask` on a `Ready` task stops
nothing. The principle: the hub's liveness and its stop come from the hub's own process, found by its command line, never from the
task. One module, `src/hub-process.ts`, serves every place that needs it:

- Find: `findHubPids` lists `bun.exe` processes whose command line matches `hub[\/]main\.ts` (what `restart-hub.ps1` of the hub
  matches too); the telegram plugins of sessions run other scripts and do not match. `hubAlive` is at least one such pid (on Linux
  the systemd unit is the process, so it asks the unit). `hub-ready.json` is not consulted: a process existing is all the restore's
  wait and the bridge need.
- Stop (`stopHub`): stop the task (it ends the hub of a task that is still `Running`), kill every hub process by pid, wait until
  none is listed (10 polls of 500 ms on the injected clock), and report the pids still alive. Used by the bridge, by `raf feature
  disable telegram`, and, as a PowerShell step (`Stop-Process` on each pid, one process not its tree, because `rig update` may run
  inside a hub session; then wait for none, then start), by the hub restart of `rig update`.
- Start (`startHub`): start the task, then wait until a hub process exists (20 polls of 500 ms).
- Wait (the restore): poll `hubAlive` every 5 s for at most `hubWaitMinutes`.
- Check (`raf check`): `hubAlive`, with the service port asking the same process list (`serviceIsRunning`).

## The lock at boot

The lock is optional. `lockAtBoot` (setting, default `false`, the owner's decision) decides whether it exists at all:

- `raf station install` (and `setup-autologon`, which ends with it) registers `RigStationLock` only with it on; with it off it
  deletes an existing `RigStationLock`, so a task left by an earlier install, or disabled by hand, goes away and the machine
  matches the setting. A settings file that is refused stops the install (`station-config`).
- `raf station lock-at-boot` with it off exits at once: `reason: lock-disabled`, nothing locked, read or recorded.
- A refused settings file (below) is not "off": the command keeps the fail-closed path and locks as the rule says.
- The risk: with the lock off, whoever is physically at the station after a reboot, autologon having signed in, gets an unlocked
  desktop. Everything below describes what the lock does when it is on.

`decideLock` (`src/station-lock.ts`) is one pure rule, evaluated in this order:

1. A decision was already made for this boot (the marker holds this boot's id): no lock (`boot-already-handled`). Never taken
   when the boot id could not be read.
2. Autologon is off in the registry: no lock (`autologon-off`). Nobody was signed in automatically.
3. Autologon names another user than the one now signing in: no lock (`other-user`).
4. The boot id could not be read: lock (`boot-unknown`).
5. Otherwise lock (`boot-logon`).

An unreadable autologon state counts as on, and an unreadable boot id counts as a new boot: a spare PIN costs less than an open
desktop. With an unreadable boot id nothing identifies the boot, so every logon locks until the log can be read again.

The lock fails closed on the settings file too: the rule reads no setting, so a `station/config.json` that is refused (bad JSON, not
an object, an unknown key such as the removed `lockBootWindowMinutes`, a value out of bounds or of the wrong type) does not stop
it. The lock is decided as usual and the answer carries the refusal in `configError`. The restore, which does read the settings,
keeps refusing on such a file: not launching is the safe side there.

The signal. With autologon on, Windows shows no sign-in screen, so the first logon of a boot is the autologon and nobody can sign
in before it. The marker `station/lock-state.json` (the boot id, the decision) makes every later logon of the same boot, a manual
sign-in after a sign-out included, a non-event whatever the time. There is no uptime window: the first logon of a boot is the
autologon however long the boot's servicing took, so a window only wrongly left such a logon unlocked.

The boot identity (`src/station-boot.ts`). Uptime cannot identify a boot: with Fast Startup (which stays on) "Shut down" followed
by power-on resumes a hibernated kernel, the uptime keeps counting, yet the user session was logged off, Autologon signs in again
and the logon task fires. The identity is the newest event 27 of `Microsoft-Windows-Kernel-Boot` in the System log, which Windows
writes once per start of the kernel with the boot type: 0x0 cold start (a restart is one too), 0x1 start from the Fast Startup
image, 0x2 resume from hibernation. Read on the owner's PC: 43 events with type 0x0 and 158 with 0x1 since the log began, one per
boot; Kernel-General event 12 is written only for cold starts, so it is not enough. A sign-out followed by a sign-in writes none.
The id is the record number and the event's time together (`72000@2026-12-03T02:53:58.9858191Z`: the record numbers start over
when the log is cleared), the event's time is "when the kernel started". It is read with `wevtutil qe System` (the query names
the provider and event 27, newest first, one event, XML) through the hidden process port; reading the System log needs no
administrator rights (checked as a non-elevated user). A failed query, an empty answer or an answer that does not parse is
"unknown". The marker compares the id as a string, so there is no tolerance to tune.

Fast Startup is the owner's setting: the setup neither reads, changes nor records it, and `HiberbootEnabled` appears nowhere in
the station code.

The lock call is `rundll32.exe user32.dll,LockWorkStation` through the hidden process port. The record is written after the
lock, and a failed lock writes nothing, so the next logon of the boot tries again.

## The first step of the restore: a pending migration bridge

A reboot is the one moment when nothing holds `~/.agent-rig`: the terminal relays of the old sessions are gone, and the only
process that may already hold files in it is the hub. When `raf install` left the bridge pending (`raf-migration-design.md`,
"A pending bridge"), `restoreSessions` runs `bridgeAtBoot` (`src/boot-bridge.ts`) before it reads anything else, so no session
reopens files in the old folder first. Not on `--dry-run`, which changes nothing; it runs also when `restoreMax` is 0 and when the
restore is already done for this boot, because the bridge does not depend on either.

Sequence, with the hub managed (the telegram feature on):

1. No bridge pending (`detectLayout` is not `bridge-pending` or `link-pending`): nothing is done, the hub is not touched.
2. Live relays (`terminals/<id>.lock` whose pid is alive and was created no later than the lock was written) hold files: nothing is
   stopped, the hub stays up; the sessions are named in the event below.
3. `stopHub` (see "The hub"): `Stop-ScheduledTask telegram-hub` (ends nothing when the task is `Ready`), then every hub process found
   by its command line is killed by pid (`killTree`) and waited for, polled every 500 ms for at most 5 s on the restore's clock. A hub
   process still alive after that: the bridge is **not** started (the step stays pending with the reason, "did not exit"), and step
   5 still starts the hub. A process table that cannot be read is reported and the bridge goes on (the rename refuses a held folder).
4. The bridge step alone (`completeBridge`: record the outside files, rename, link, carry late files, snapshot), under the lock of
   `~/.raf`. A rename that still fails (the hub's task started again in the middle, see the race) repeats steps 3 and 4 once.
5. `startHub`, in a `finally`: `Start-ScheduledTask telegram-hub`, then a wait until a hub process exists (at most 10 s); whatever
   the bridge did or threw, the hub is started again. A hub that does not appear is named in the event.
6. One event, `migration-bridged` (info) or `migration-bridge-pending` (warn, "Migration bridge still pending: ..." with the reason,
   the sessions that hold files, or the hub that could not be stopped or started). It is written after the hub is up, so the hub
   forwards it to the owner in Telegram. Then the usual restore goes on with `~/.raf` as its data folder. The answer of
   `raf session restore` carries `bridge`: `none`, `bridged`, `pending` or `failed`.

Without the telegram feature there is no hub to stop: the bridge step runs once, the hub is neither stopped nor started.

The race. `telegram-hub` and `RigStationRestore` both start at the logon; the restore has a 15 s delay so the hub is normally up
and holds files when the check runs, which is what the stop handles (the task is `Ready` by then; only the process tells). If the hub's task is slower than the delay, the check finds no
hub, the bridge runs without the stop, and the hub starts afterwards (our own `Start-ScheduledTask` at step 5 is then a no-op or
the first start). The remaining window is a hub that starts between step 3 and the rename: the rename fails, step 4 repeats the stop
once, and a hub that dies in the instant between the rename and the link is started by step 5. A restore task is in its own job,
so stopping the hub's task does not end it. A `raf install` rerun started from inside a session the hub launched is in the hub's
job and would be ended by the stop; run it from an ordinary terminal.

## Which sessions are restored

`raf session restore [--dry-run] [--force]` (`src/station-restore.ts`) reads Rig's session records without the retention that
`lookupSession` applies (that one deletes a record whose transcript is gone). A session is open at shutdown when all hold, judged
in this order (the first failing one is the reported reason):

1. No process of it is running now (else `running`).
2. It has at least one process file in `sessions/<id>/processes/`. The SessionEnd hook deletes its own process file, so a session
   with none was closed cleanly (else `clean-end`).
3. A process of it was created before this boot, so it died with the reboot or the shutdown (else `not-before-boot`). "This boot"
   is the time of the boot identity's event (the start of the kernel), not `now - uptime`: with Fast Startup the uptime goes
   on across a shutdown, so by it the sessions would look newer than the boot and nothing would be restored. A process with no
   creation time proves nothing and does not count.
4. The owner did not end it through rig after its newest process started (else `owner-ended`). `raf session stop`, `cleanup` and
   `mode` kill the process, so its process file stays and looks like a reboot casualty; they write
   `sessions/<id>/owner-ended.json` (`src/session-owner-end.ts`, written at the two places that kill a session: `endSession` and the
   stop poller). A later `raf session run` starts a newer process and the marker no longer counts.
5. Its last activity (the newer of the transcript's last write and the newest process start) is within `restoreMaxAgeHours`
   (else `too-old`).
6. Its directory still exists (else `no-directory`).

The rest are ordered by last activity, newest first, and the first `restoreMax` are restored (the others are `over-cap`).
A window closed by hand without a clean SessionEnd looks the same as a casualty and is restored if recent; that is the one case
the rule cannot tell apart.

How. Each session is launched with the same code as `raf session run <id>` (`runSession`: same id, same Telegram plugin channels,
account lookup and mode from the transcript), one after another: `runSession` returns once the session registered (up to 90 s),
then `restoreGapSeconds` pass before the next. Before the first launch, with the telegram feature on, the restore waits up to
`hubWaitMinutes` for a hub process to exist (the Telegram plugin needs a hub to register with; the task's state would never say so,
see "The hub") and launches anyway after that, reporting `hub: not-running`. The wait can last minutes and the hub itself starts a
session when a topic message arrives, so just before each launch the session is checked again: a process of it alive, or a live
terminal relay holding `terminals/<id>.lock`, and it is skipped (`running` in `skipped`), never launched twice, with no failure event. A restore is once per boot: `station/restore-state.json` holds the boot id, written before the first
launch (a restore cut off by a second reboot belongs to the old boot); when the boot id cannot be read the restore refuses
(`station-boot`) and launches nothing, because without it neither the casualties of the boot nor a repeat can be told;
`--force` ignores it, `--dry-run` shows the selection and
changes nothing. Each restored session gets one event, `session-restored`, in `~/.raf/events.jsonl`, which the hub forwards to the
owner in Telegram like every Rig event; a failed launch gets `session-restore-failed` (warn) and the next session still starts.

### Waking an interrupted session

A restored session whose work the reboot cut off continues by itself; the others open at their prompt and wait. The code decides
from the transcript (`src/transcript-tail.ts`, read from the end, one block at a time), by the last record that is part of the
conversation:

- an assistant record whose `stop_reason` is `tool_use` (the tool call was made, nothing answered it): interrupted;
- a user record the model never answered (a typed message, a `tool_result`, a message from a channel): interrupted;
- an assistant record with any other stop (`end_turn`): idle;
- looked through, because they say nothing about the end: sub-agent lines (`isSidechain`), meta lines of the CLI (`isMeta` without a
  channel origin), local-command echoes, titles, mode records, and a last line the reboot cut in half; ending on purpose, so idle:
  a pressed Esc (`[Request interrupted by user`) and a compact summary.

A session the owner ended and a clean end never reach this check: they are out of the selection already ("Which sessions are
restored"). A transcript that is missing, unreadable or has no conversation is not interrupted.

An interrupted session is launched with a first message, fixed text in the station language (`wakePrompt` in `src/messages.ts`):
"The station rebooted; continue the interrupted work from where it stopped." It is the positional prompt of the resume launch,
`claude [<channel flag> plugin:<id>] --resume <id> [--permission-mode <m>] "<prompt>"` (the channel flag is decided by "The channel
approval" below; the CLI reference documents `claude -r "<session>" "query"`;
a probe with `-p` confirmed that the prompt does not take the place of the session id). It is the last argument: on the Windows
`cmd.exe` line it is quoted, so the text holds none of `" % ^ & | < > !` (a test checks both languages); through the terminal relay it
is one element of the argument array. The result's `woken` lists the sessions launched with it (a dry run lists the ones that
would be), `restore-state.json` and `raf station status` (`lastRestore.woken`) keep it, and the session's `session-restored` event
says that it was given a first message.

## Docker Desktop

The factory needs Docker's engine. Docker starts at logon only when all three hold, each found at a real reboot where Docker stayed
down and nothing said so:

1. the Run entry `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `Docker Desktop` exists (`Docker Desktop.exe -Autostart`);
2. Windows' Startup-apps toggle has not disabled it: under `HKCU\...\Explorer\StartupApproved\Run` the value `Docker Desktop` (12-byte
   REG_BINARY) is absent or its first byte is even (`02` enabled; `03` disabled, which the toggle in Task Manager, Startup apps writes);
3. Docker's own `AutoStart` is true (`%APPDATA%\Docker\settings-store.json`; the Run entry exits at once while it is false).

One function, `dockerStartsAtLogon` in `src/station-docker.ts`, reads the three (registry and file are only read, never written) and
returns `on`, `off` or `unknown` with a reason: `ok`, or the failing switch (`run-missing`, `startup-disabled`, `autostart-off`; an
unreadable one is `run-unreadable`, `startup-unreadable`, `autostart-unreadable`). An off switch wins over an unreadable one. Both
checks apply only when the `factory` feature is on:

- `raf station status` reports `docker.autoStart` (the state) and `docker.reason`. Anything but `on` adds a text to `warnings` that names
  the failing switch and how to turn it on: for `startup-disabled` Task Manager, Startup apps, Docker Desktop, Enable; otherwise
  Docker's setting "Start Docker Desktop when you sign in" (which recreates a missing Run entry).
- At the end of the restore (after the sessions, which do not need Docker) the engine is probed with `docker info` (15 s per probe,
  the factory supervisor's probe limit, polled every 5 s like the hub wait) until the window of `hubWaitMinutes` counted from the
  start of the restore has passed, at least once. An engine still down then gives one event, `docker-engine-down` (warn), which the
  hub forwards like every Rig event, and `docker: not-running` in the result. A dry run checks nothing. The event runs the same
  `dockerStartsAtLogon` check and, when it is not `on`, appends the failing switch and its fix to the text.
- The checklist tells the owner to switch on "Start Docker Desktop when you sign in" and to check that Task Manager, Startup apps shows
  Docker Desktop as Enabled. Rig never changes Docker's settings or the registry.

## Settings

`~/.raf/station/config.json`, every key optional, a wrong value refused with the key named. None of the defaults is measured.

| Key | Default | Source |
|---|---|---|
| `restoreMax` | 6 (0 turns the restore off) | Judgment: a handful of working sessions on one home PC, each a terminal and a Claude process; the cap stops a backlog from starting at once |
| `restoreMaxAgeHours` | 48 | Judgment: a session idle over a weekend is still the owner's; older ones are old work |
| `restoreGapSeconds` | 5 | Judgment: `runSession` already waits for each registration; the gap only spreads CPU and network load |
| `hubWaitMinutes` | 5 | Judgment: the hub's task starts at the same logon, seconds to a minute is normal |
| `lockAtBoot` | `false` (boolean) | The owner's decision: no lock after the autologon; `true` registers `RigStationLock` and makes `lock-at-boot` lock. The risk is stated under "The lock at boot" |

## The one-time setup

`raf station setup-autologon [--undo]` (`src/station-autologon.ts`, `scripts/station/setup-elevated.ps1`).

Setup reads three registry values (`reg query ... /v name`, never the Winlogon key as a whole, so a `DefaultPassword` there is never
printed), and starts the script through **one** UAC prompt only if something needs doing. The script, elevated:

1. sets `DevicePasswordLessBuildVersion` to 0 ("only allow Windows Hello sign-in" off) when it is on;
2. downloads Autologon from `https://download.sysinternals.com/files/AutoLogon.zip` into a fresh folder under Program Files (only
   administrators can write there, so nothing can swap the program between the check and the start), checks that
   the Authenticode signature is valid and the signer is Microsoft Corporation, and starts the program **with no arguments**.
   The owner accepts the license and types the password into Autologon's own window. The password never reaches a command line,
   a log, a file or this code; Windows stores it encrypted as an LSA secret.

Then it reads the values back, registers the tasks (the restore task, and the lock task only with `lockAtBoot`) and prints what is set (the answer holds the before and after of each value,
the tasks and the state of the factory's task, and notes). Nothing else needs administrator rights, so the tasks are registered
by the unelevated part (an elevated registration would bind them to the administrator's token).

Idempotent: with everything already set there is no UAC prompt and no change; the tasks are replaced by identical ones. The
first change records the old values once in `station/setup.json` (a retry never takes its own earlier changes for the originals).

Undo. Autologon 3.1 has no command-line switch to disable autologon (its usage line is `autologon <user> <domain> <password>`,
checked in the binary; Disable exists only as a button). So `--undo` sets `AutoAdminLogon` to 0 (what the Disable button resets),
removes a plain `DefaultPassword` value if some tool left one, puts the Hello-only value back from the record, removes the
tasks, and opens Autologon so the owner presses Disable, which wipes the stored password. Until then Windows may still hold the
encrypted password, though it is no longer used. The factory's task is not touched.

## The channel approval

A session that loads the Telegram channel with `--dangerously-load-development-channels` shows a warning dialog ("Loading development
channels ... 1. I am using this for local development / 2. Exit") that waits for a key press, so an unattended start blocks on it.
Claude Code's managed settings can approve the channel instead: with `channelsEnabled: true` and the plugin in
`allowedChannelPlugins`, `--channels plugin:<name>@<marketplace>` loads it with no dialog. A plugin that is not approved, given to
`--channels`, starts silently without its channel.

**Which flag a launch gets** (`src/channel-approval.ts`, `channelFlag`; every launch line, with or without the terminal relay, takes it
from there): per plugin, `--channels` when the managed settings approve that plugin, otherwise `--dangerously-load-development-channels`,
so a station without the approval still gets its channel (with the dialog). `prepareLaunch` reads the file at every launch
(`readApprovedChannels`) and hands the approved ids to `buildLaunchCommand`; a missing, unreadable or malformed file, a
`channelsEnabled` that is not exactly `true`, a plugin listed with another marketplace, or a platform other than Windows approves
nothing. The file is `%ProgramFiles%\ClaudeCode\managed-settings.json` (Claude Code's Windows path for managed settings).

**`raf station allow-channel [--undo]`** (`src/station-channel.ts`, `scripts/station/channel-elevated.ps1`). The merge is done in
TypeScript on the file as it was read; the one elevated step only writes the result:

- Allow sets `channelsEnabled: true` and appends `{"plugin": "telegram-hub", "marketplace": "telegram-hub"}` to
  `allowedChannelPlugins` (created if absent), keeps every other key and every other approved plugin in place, and creates the folder
  or the file when they are missing. Written as indented JSON. A file that is not one JSON object, or a list key that is not a list,
  is refused untouched. With the approval already there, nothing is asked and nothing is written.
- One UAC prompt. The script takes the new content as base64 and the SHA-256 of the file as raf read it (`absent` when there was
  none), and refuses (exit 5) when the file is no longer that, so an edit made while the prompt was open is never overwritten. Its
  target is fixed in the script (it is no parameter), it reaches no network and no registry, and it writes through a staging file
  moved over the target. Exit codes: 0 done, 4 write failed, 5 file changed, 6 content not one JSON object, 9 (from raf) the prompt
  was declined.
- What raf set is recorded in `station/channel.json` through the runtime ports (`addedEntry`, how `channelsEnabled` stood before,
  whether raf created the list and the file); a repeat keeps the first record, and a failed or declined write puts the earlier record
  back. `--undo` removes only that: its entry, `channelsEnabled` only if raf set it (back to the owner's earlier value, or removed)
  and only while it is still `true`, the list if raf created it and it is empty, the file if raf created it and nothing else is in it.
  Without a record there is nothing to undo, so an approval the owner wrote by hand stays.
- Sessions already running keep their old start; the next start of each uses the approval.

`raf station status` shows `channel: { approved, plugin, managedSettings, flag }`: the flag the next launch gets.

## Checklist for the owner

The Russian text is in the message catalogue (`src/messages-ru.ts`, `station.ownerChecklist`; this repository allows Cyrillic in no
other file) and `raf station checklist ru` prints it. The steps, in English (`raf station checklist en`):

1. Sit at the PC, signed in as yourself, and open a terminal.
2. Run: `raf station setup-autologon`
3. Windows asks for permission (a UAC prompt): press Yes. It appears once.
4. The Microsoft Autologon window opens. Accept the license, check that the user name is yours, type the password of your Windows
   account (not the PIN) and press Enable. The password goes only into that window; Windows stores it encrypted.
5. Close the Autologon window. The command prints what it set: autologon must show as on.
6. If this machine runs the factory: in Docker Desktop open Settings, General and turn on "Start Docker Desktop when you sign in".
   Then check that Task Manager, Startup apps shows Docker Desktop as Enabled (Windows can switch it off separately). Without both Docker
   does not start at logon, and the factory and its database stay down.
7. Run: `raf station allow-channel`. Windows asks for permission once more (UAC): press Yes. It approves the Telegram channel in
   Claude Code's managed settings, so sessions start with no "development channels" warning that would wait for a key press
   (`raf station status` shows `channel: approved`).
8. Restart the PC once to check, then shut it down and power it on once more (Fast Startup stays on, and that start must work
   too): each time it must sign in by itself. In a couple of minutes the Telegram hub, the factory and your Claude sessions come
   back by themselves.
9. To undo everything: `raf station setup-autologon --undo` (the Autologon window opens again: press Disable) and
   `raf station allow-channel --undo`.

## Tests

With a fake registry, System event log, Scheduled Tasks, lock call, elevated step and clock (`tests/fakes/station-world.ts`; the
fake log models what each kind of start does to the event and to the uptime): the lock decision table and a mutation check on it
(nine broken copies of the rule, each must fail the table); a cold boot locks, a Fast Startup start locks, a restart locks, a
manual sign-in after a sign-out does not, an unreadable log locks, each kind of refused settings file still locks, and a boot identity taken from the uptime alone fails the Fast
Startup start (`tests/station-lock.test.ts`); the selection rule, order, cap, gap, hub wait, once-per-boot, dry run, the owner's
end marker, the restore across a Fast Startup start and after a restart, and the refusal on an unreadable log
(`tests/station-restore.test.ts`); the wake-up (an interrupted transcript gets the first message, an idle one does not, `woken` in the
result, the dry run, both languages free of `cmd.exe` special characters: `tests/station-restore.test.ts`; the transcript verdicts
and the first message on each platform's launch line: `tests/transcript-tail.test.ts`; mutation checks by hand: an assistant record
always read as interrupted, and the prompt passed to every launch, each fail tests); the tasks' XML, the setup's idempotence, undo, retry, that Fast Startup is never touched,
and a canary password that must appear in no argument, file, answer or event (`tests/station-setup.test.ts`); the boot bridge on a
real temporary home with a fake hub (`tests/boot-bridge.test.ts`: kill by pid, bridge, start before the first launch, with the hub's task `Ready`; a bridge that
fails still starts the hub and sends one event; no pending bridge or a dry run leaves the hub alone; live relays are named and nothing is stopped; the same for a `raf install` rerun; mutation checks: skipping the
kill, the wait, or the relay check each fails a test; a hub whose process a kill does not end keeps the bridge unstarted; a hub
process that appears late or never is waited for or named); the hub wait and the skip of a running session, with the task `Ready`
throughout and the hub only in the process list (`tests/station-restore.test.ts`: a live hub ends the wait at once; a session that
became live during the wait, or whose terminal lock a live relay holds, is not launched); `lockAtBoot` off registers no lock task,
deletes an existing one, and makes `lock-at-boot` exit without locking (`tests/station-setup.test.ts`, `tests/station-lock.test.ts`);
the service query and the restart script (`tests/service-bus.test.ts`); each of these mutation-checked by hand; the script's rules
on its text and PowerShell's parser (`tests/station-script.test.ts`). The channel approval (`tests/station-channel.test.ts`, with the
fake's model of `channel-elevated.ps1`): the merge keeps other keys and plugins, the undo removes only raf's own, a stale file, a
declined prompt and a failed write change nothing, and the launcher picks the flag from the file (approved, not approved, absent,
malformed, another platform); 21 mutation checks by hand (flag always one value, a loose approval rule, a merge or an undo that drops
other keys, no stale check, a record not kept or not rolled back, ...) each fail a test. The script's own exit codes were run by hand
against a copy that points at a scratch folder (write, stale file 5, bad content 6, delete).

Not covered by a test, because it needs the real machine: a real reboot with autologon, the lock appearing before the shell, `wt.exe`
opening in a locked session, `conhost --headless` under Task Scheduler at logon, and a SessionEnd hook that does or does not run when
a terminal window is closed. They are one line each in the real-logon checklist of `docs/agent-factory/testing.md`, to be run on the
first real reboot.
