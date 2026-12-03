# Station autostart design

The station is the owner's Windows PC that runs the Telegram hub, the factory and the Claude sessions. The owner's decision: it
comes up after any reboot (a Windows update, a power cut, a remote reboot) with nobody at the PC. Windows signs in by itself, the
screen locks at once, the hub, the factory and the Claude sessions start without help, and the owner unlocks with the PIN when they
come. This spec describes how that works now; the commands are `raf station ...` and `raf session restore`.

## What runs at boot, in order

1. Windows boots and signs the owner's account in with Sysinternals Autologon's stored credentials (a boot-time sign-in screen
   never appears).
2. At that logon, in parallel, each as the signed-in user with an interactive token and ordinary rights:
   - `RigStationLock` (no delay, priority 4): `raf station lock-at-boot`. It decides and, when it is the boot's own autologon,
     locks the workstation. It starts first on purpose and does the least: two registry reads and one file read before the lock.
   - `telegram-hub`: the hub's own Scheduled Task (not changed here).
   - `RigFactoryExecutor`: `raf factory start`, the factory's own task from `raf factory install` (`deployment.md`). Not
     changed here; `raf station status` and `install` only report its state.
   - `RigStationRestore` (15 s delay): `raf session restore`. It waits for the hub's task to be running, then reopens the sessions.
3. The screen is locked within a second or two of the desktop appearing; the other starts run behind the lock.

`RigStationLock` and `RigStationRestore` run `conhost.exe --headless <raf command>`, so no console window is ever created (a
logon task that starts a console program otherwise shows a window for as long as the program runs). They are registered from
XML by `raf station install` (flags of `schtasks /Create` cannot state a trigger for this user alone, a priority and a delay).
Neither needs administrator rights. `raf install` is not changed: it also runs on servers and development machines, where a
lock at boot is wrong; `raf station setup-autologon` runs `raf station install` as its last step.

## The lock at boot

`decideLock` (`src/station-lock.ts`) is one pure rule, evaluated in this order:

1. A decision was already made for this boot: no lock (`boot-already-handled`).
2. Autologon is off in the registry: no lock (`autologon-off`). Nobody was signed in automatically.
3. Autologon names another user than the one now signing in: no lock (`other-user`).
4. Uptime is not below the window: no lock (`late-logon`).
5. Otherwise lock (`boot-logon`).

An unreadable autologon state counts as on: a spare PIN costs less than an open desktop.

The signal. With autologon on, Windows shows no sign-in screen, so the first logon of a boot is the autologon and nobody can sign
in before it. The marker `station/lock-state.json` (the boot's start, the decision) makes every later logon of the same boot,
a manual sign-in after a sign-out included, a non-event whatever the uptime. Uptime alone was rejected: a sign-in inside the
window but after the autologon would be locked again. The window is only the second line, for a first logon that comes long
after the boot (autologon failed, someone signed in later). The boot is identified by `now - uptime`; two runs of one boot
agree within `BOOT_TOLERANCE_MS` (15 s), a different boot starts a whole shutdown and start later. The tolerance is a judgment,
and small on purpose: too wide merges two boots in a row and a logon escapes the lock, while a clock step beyond it only means a
later logon inside the window is judged once more (one extra lock of a manual sign-in).

Numbers (all judgments for a home PC, none measured, each a setting): the window is 60 minutes (`lockBootWindowMinutes`),
generous because Windows can spend many minutes on boot-time servicing after an update before the autologon happens.

Fast Startup is turned off by the setup (`HiberbootEnabled` = 0). Windows keeps counting uptime across a "Shut down" with Fast
Startup, so a power-on after a shutdown would not look like a boot; a restart, an update reboot and a power cut are real boots
either way. The setup records the old value and the undo puts it back.

The lock call is `rundll32.exe user32.dll,LockWorkStation` through the hidden process port. The record is written after the
lock, and a failed lock writes nothing, so the next logon of the boot tries again.

## Which sessions are restored

`raf session restore [--dry-run] [--force]` (`src/station-restore.ts`) reads Rig's session records without the retention that
`lookupSession` applies (that one deletes a record whose transcript is gone). A session is open at shutdown when all hold, judged
in this order (the first failing one is the reported reason):

1. No process of it is running now (else `running`).
2. It has at least one process file in `sessions/<id>/processes/`. The SessionEnd hook deletes its own process file, so a session
   with none was closed cleanly (else `clean-end`).
3. A process of it was created before this boot, so it died with the reboot (else `not-before-boot`). A process with no creation
   time proves nothing and does not count.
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
`hubWaitMinutes` for the hub's task to be running (the Telegram plugin needs a hub to register with) and launches anyway after that,
reporting `hub: not-running`. A restore is once per boot: `station/restore-state.json` holds the boot, written before the first
launch (a restore cut off by a second reboot belongs to the old boot); `--force` ignores it, `--dry-run` shows the selection and
changes nothing. Each restored session gets one event, `session-restored`, in `~/.raf/events.jsonl`, which the hub forwards to the
owner in Telegram like every Rig event; a failed launch gets `session-restore-failed` (warn) and the next session still starts.

## Settings

`~/.raf/station/config.json`, every key optional, a wrong value refused with the key named. None of the defaults is measured.

| Key | Default | Source |
|---|---|---|
| `restoreMax` | 6 (0 turns the restore off) | Judgment: a handful of working sessions on one home PC, each a terminal and a Claude process; the cap stops a backlog from starting at once |
| `restoreMaxAgeHours` | 48 | Judgment: a session idle over a weekend is still the owner's; older ones are old work |
| `restoreGapSeconds` | 5 | Judgment: `runSession` already waits for each registration; the gap only spreads CPU and network load |
| `lockBootWindowMinutes` | 60 | Judgment, see the lock |
| `hubWaitMinutes` | 5 | Judgment: the hub's task starts at the same logon, seconds to a minute is normal |

## The one-time setup

`raf station setup-autologon [--undo]` (`src/station-autologon.ts`, `scripts/station/setup-elevated.ps1`).

Setup reads three registry values (`reg query ... /v name`, never the Winlogon key as a whole, so a `DefaultPassword` there is never
printed), and starts the script through **one** UAC prompt only if something needs doing. The script, elevated:

1. sets `DevicePasswordLessBuildVersion` to 0 ("only allow Windows Hello sign-in" off) when it is on;
2. sets `HiberbootEnabled` to 0 (Fast Startup off), see the lock;
3. downloads Autologon from `https://download.sysinternals.com/files/AutoLogon.zip` into a fresh folder under Program Files (only
   administrators can write there, so nothing can swap the program between the check and the start), checks that
   the Authenticode signature is valid and the signer is Microsoft Corporation, and starts the program **with no arguments**.
   The owner accepts the license and types the password into Autologon's own window. The password never reaches a command line,
   a log, a file or this code; Windows stores it encrypted as an LSA secret.

Then it reads the values back, registers the two tasks and prints what is set (the answer holds the before and after of each value,
the tasks and the state of the factory's task, and notes). Nothing else needs administrator rights, so the tasks are registered
by the unelevated part (an elevated registration would bind them to the administrator's token).

Idempotent: with everything already set there is no UAC prompt and no change; the tasks are replaced by identical ones. The
first change records the old values once in `station/setup.json` (a retry never takes its own earlier changes for the originals).

Undo. Autologon 3.1 has no command-line switch to disable autologon (its usage line is `autologon <user> <domain> <password>`,
checked in the binary; Disable exists only as a button). So `--undo` sets `AutoAdminLogon` to 0 (what the Disable button resets),
removes a plain `DefaultPassword` value if some tool left one, puts the two values above back from the record, removes the two
tasks, and opens Autologon so the owner presses Disable, which wipes the stored password. Until then Windows may still hold the
encrypted password, though it is no longer used. The factory's task is not touched.

## Checklist for the owner

The Russian text is in the message catalogue (`src/messages-ru.ts`, `station.ownerChecklist`; this repository allows Cyrillic in no
other file) and `raf station checklist ru` prints it. The steps, in English (`raf station checklist en`):

1. Sit at the PC, signed in as yourself, and open a terminal.
2. Run: `raf station setup-autologon`
3. Windows asks for permission (a UAC prompt): press Yes. It appears once.
4. The Microsoft Autologon window opens. Accept the license, check that the user name is yours, type the password of your Windows
   account (not the PIN) and press Enable. The password goes only into that window; Windows stores it encrypted.
5. Close the Autologon window. The command prints what it set: autologon must show as on.
6. Restart the PC once to check: it must sign in by itself and lock the screen within seconds. Unlock it with your PIN. In a couple
   of minutes the Telegram hub, the factory and your Claude sessions come back by themselves.
7. To undo everything: `raf station setup-autologon --undo` (the Autologon window opens again: press Disable).

## Tests

With a fake registry, Scheduled Tasks, lock call, elevated step and clock (`tests/fakes/station-world.ts`): the lock decision
table and a mutation check on it (ten broken copies of the rule, each must fail the table); boot autologon locks and a manual
sign-in does not (`tests/station-lock.test.ts`); the selection rule, order, cap, gap, hub wait, once-per-boot, dry run and the
owner's end marker (`tests/station-restore.test.ts`); the tasks' XML, the setup's idempotence, undo, retry and a canary password
that must appear in no argument, file, answer or event (`tests/station-setup.test.ts`); the script's rules on its text and
PowerShell's parser (`tests/station-script.test.ts`).

Not covered by a test, because it needs the real machine: a real reboot with autologon, the lock appearing before the shell, `wt.exe`
opening in a locked session, `conhost --headless` under Task Scheduler at logon, and a SessionEnd hook that does or does not run when
a terminal window is closed. They are one line each in the real-logon checklist of `docs/agent-factory/testing.md`, to be run on the
first real reboot.
