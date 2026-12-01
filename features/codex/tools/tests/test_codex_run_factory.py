"""codex-run.py as the Agent Factory drives it: the versioned JSON interface, the switch that leaves restarts and the run
limit to the factory, and the pid-plus-creation-time identity of the processes of a job. The interactive CLI that these
switches must not change is pinned by test_codex_run_compat.py.

Every Codex process here is a test program (fake_codex.py); the real `codex` is never started, and the jobs folder, the
models cache and the home folder of every run are temporary ones."""
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

# Every process a test starts goes through the shared hidden-window, ledgered starter.
_spawn_spec = importlib.util.spec_from_file_location(
    "process_spawn", Path(__file__).resolve().parents[4] / "base" / "tools" / "process-spawn.py")
process_spawn = importlib.util.module_from_spec(_spawn_spec)
_spawn_spec.loader.exec_module(process_spawn)

TESTS = Path(__file__).resolve().parent
SCRIPT = TESTS.parent / "codex-run.py"
FAKE_CODEX = TESTS / "fake_codex.py"
spec = importlib.util.spec_from_file_location("codex_run", SCRIPT)
cr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cr)

# Bounds the wait for a job that does not stop; a job that stops returns at once.
JOB_STOP_TIMEOUT_SECONDS = 10
SLEEPER = [sys.executable, "-c", "import time; time.sleep(600)"]
LUNA_CACHE = {"models": [{"slug": "gpt-6-luna", "visibility": "list", "supported_reasoning_levels": [{"effort": "high"}, {"effort": "medium"}]}]}
STATE_KEYS_OF_A_FACTORY_JOB = {"factory", "run_seconds"}


class FactoryCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="codex-run-factory-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.jobs = self.tmp / "jobs"
        self.jobs.mkdir()
        patcher = mock.patch.multiple(cr, JOBS_DIR=self.jobs, MODELS_CACHE=self.tmp / "models_cache.json", HOME=self.tmp / "home",
                                      POLL_SECONDS=0.01)
        patcher.start()
        self.addCleanup(patcher.stop)
        # the usage budget has its own tests (test_codex_budget.py); here the job machinery is under test
        budget_off = mock.patch.object(cr, "enforce_budget")
        budget_off.start()
        self.addCleanup(budget_off.stop)
        (self.tmp / "models_cache.json").write_text(json.dumps(LUNA_CACHE), encoding="utf-8")
        self.children = []
        self.addCleanup(self.stop_children)

    def stop_children(self):
        for child in self.children:
            if child.poll() is None:
                child.kill()
            child.wait()

    def sleeper(self):
        child = process_spawn.popen(SLEEPER, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.children.append(child)
        return child

    def make_job(self, name="job1", **fields):
        d = self.jobs / name
        d.mkdir()
        state = {"job": name, "line": "luna", "slug": "gpt-6-luna", "effort": "high", "read_only": False, "cwd": str(self.tmp),
                 "created": cr.now(), "updated": cr.now(), "restarts": 0, "notes": [], "session_id": "session", "status": "running"}
        state.update(fields)
        cr.write_json(d / "state.json", state)
        (d / "heartbeat").touch()
        return d

    def call(self, *argv):
        """Run the command line through main(); returns (exit code, parsed JSON of stdout)."""
        out = io.StringIO()
        code = 0
        with mock.patch.object(sys, "argv", ["codex-run.py", *argv]), redirect_stdout(out):
            try:
                cr.main()
            except SystemExit as e:
                code = e.code
        return code, json.loads(out.getvalue())

    def call_text(self, *argv):
        """Run the command line through main() in text mode; returns the text of stdout."""
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["codex-run.py", *argv]), redirect_stdout(out):
            cr.main()
        return out.getvalue()

    def start_args(self, *extra):
        prompt = self.tmp / "prompt.md"
        prompt.write_text("do it", encoding="utf-8")
        return ["start", "--model", "luna", "--effort", "high", "--prompt-file", str(prompt), "--cwd", str(self.tmp), *extra]


class JsonInterfaceTest(FactoryCase):
    def test_the_interface_has_a_version_and_every_reply_carries_it(self):
        self.assertEqual(cr.JSON_INTERFACE_VERSION, 1)
        self.make_job(status="done", ended=cr.now())
        for argv, command in ((["status", "job1"], "status"), (["list", "--json"], "list"), (["check"], "check"),
                              (["wait", "job1", "--interval", "0", "--json"], "wait"), (["attach", "job1", "--interval", "0", "--json"], "attach"),
                              (["cancel", "job1", "--json"], "cancel")):
            with self.subTest(command=command):
                code, reply = self.call(*argv)
                self.assertEqual((code, reply["version"], reply["ok"], reply["command"]), (0, 1, True, command))

    def test_an_error_is_a_json_object_with_a_code_and_exit_code_one(self):
        code, reply = self.call("status", "nope")
        self.assertEqual(code, 1)
        self.assertEqual((reply["version"], reply["ok"], reply["command"], reply["error"]["code"]), (1, False, "status", "no_job"))
        code, reply = self.call("status", "../escape")
        self.assertEqual((code, reply["error"]["code"]), (1, "no_job"))
        code, reply = self.call(*self.start_args("--factory", "--json"))
        self.assertEqual((code, reply["error"]["code"]), (1, "error"))
        self.assertIn("--run-seconds", reply["error"]["message"])
        self.make_job("running-job", status="running", supervisor_pid=os.getpid())
        code, reply = self.call("cleanup", "running-job")
        self.assertEqual((code, reply["error"]["code"]), (1, "not_finished"))
        self.assertTrue((self.jobs / "running-job").exists())

    def test_a_refused_start_is_reported_as_refused(self):
        with mock.patch.object(cr.account_allowlist, "refuse_if_blocked", side_effect=SystemExit("REFUSED: codex is blocked here")):
            code, reply = self.call(*self.start_args("--json"))
        self.assertEqual((code, reply["error"]["code"]), (1, "refused"))

    def test_start_json_creates_a_factory_job_with_its_switches_in_the_state(self):
        with mock.patch.object(cr, "spawn_supervisor") as spawn:
            code, reply = self.call(*self.start_args("--json", "--factory", "--run-seconds", "900", "--tag", "exec-1", "--codex-path", "C:/x/codex.exe"))
        self.assertEqual(code, 0)
        job_dir = spawn.call_args.args[0]
        state = cr.read_json(job_dir / "state.json")
        self.assertEqual((state["factory"], state["run_seconds"], state["tag"], state["codex_path"]), (True, 900, "exec-1", "C:/x/codex.exe"))
        view = reply["state"]
        self.assertEqual((reply["job"], view["job"], view["status"], view["factory"], view["run_seconds"], view["tag"], view["job_dir"], view["terminal"]),
                         (job_dir.name, job_dir.name, "starting", True, 900, "exec-1", str(job_dir), False))

    def test_status_reads_and_changes_nothing(self):
        d = self.make_job(status="running", supervisor_pid=os.getpid(), supervisor_created=cr.process_created(os.getpid()), factory=True, run_seconds=60)
        old = time.time() - 500
        os.utime(d / "heartbeat", (old, old))
        before = {p.name: (p.read_bytes(), p.stat().st_mtime) for p in d.iterdir()}
        code, reply = self.call("status", "job1")
        self.assertEqual(code, 0)
        self.assertEqual(reply["state"]["status"], "running")
        self.assertTrue(reply["state"]["supervisor"]["alive"])
        self.assertEqual({p.name: (p.read_bytes(), p.stat().st_mtime) for p in d.iterdir()}, before)

    def test_status_names_a_job_whose_supervisor_died_without_writing_it(self):
        d = self.make_job(status="running", supervisor_pid=2_000_000_000)
        before = (d / "state.json").read_bytes()
        _, reply = self.call("status", "job1")
        view = reply["state"]
        self.assertEqual((view["status"], view["recorded_status"], view["lost"], view["terminal"], view["error"]),
                         ("blocked", "running", True, True, "supervisor process died"))
        self.assertEqual((d / "state.json").read_bytes(), before)
        (d / "last.md").write_text("STATUS: done\n", encoding="utf-8")
        _, reply = self.call("status", "job1")
        self.assertEqual((reply["state"]["status"], reply["state"]["error"], reply["state"]["last_path"]), ("done", None, str(d / "last.md")))

    def test_a_job_that_is_still_starting_is_not_lost(self):
        self.make_job(status="starting", supervisor_pid=None)
        _, reply = self.call("status", "job1")
        self.assertEqual((reply["state"]["status"], reply["state"]["lost"]), ("starting", False))

    def test_wait_json_carries_the_digest_and_the_final_flag(self):
        d = self.make_job(status="done", ended=cr.now(), started=cr.now() - 120)
        (d / "last.md").write_text("Result.\nSTATUS: done\n", encoding="utf-8")
        _, reply = self.call("wait", "job1", "--interval", "0", "--json")
        self.assertTrue(reply["final"])
        self.assertIn("codex job job1 · done · gpt-6-luna/high", reply["digest"])
        self.assertIn("STATUS: done", reply["digest"])
        self.assertEqual(reply["state"]["status"], "done")

    def test_reply_json_resumes_the_job(self):
        d = self.make_job(status="question", ended=cr.now(), factory=True, run_seconds=100)
        prompt = self.tmp / "answer.md"
        prompt.write_text("option A", encoding="utf-8")
        with mock.patch.object(cr, "spawn_supervisor") as spawn:
            code, reply = self.call("reply", "job1", "--prompt-file", str(prompt), "--run-seconds", "300", "--json")
        spawn.assert_called_once_with(d)
        self.assertEqual((code, reply["state"]["status"], reply["state"]["run_seconds"]), (0, "starting", 300))

    def test_list_json_filters_by_activity_and_tag_and_names_unreadable_states(self):
        self.make_job("a-done", status="done", tag="t1")
        self.make_job("b-live", status="running", supervisor_pid=os.getpid(), supervisor_created=cr.process_created(os.getpid()), tag="t2")
        self.make_job("c-dead", status="running", supervisor_pid=2_000_000_000, tag="t1")
        (self.jobs / "d-broken").mkdir()
        (self.jobs / "d-broken" / "state.json").write_text("{not json", encoding="utf-8")
        (self.jobs / "e-empty").mkdir()
        _, reply = self.call("list", "--json")
        self.assertEqual([j["job"] for j in reply["jobs"]], ["a-done", "b-live", "c-dead"])
        self.assertEqual(reply["unreadable"], ["d-broken"])
        _, reply = self.call("list", "--json", "--active")
        self.assertEqual([j["job"] for j in reply["jobs"]], ["b-live"])
        _, reply = self.call("list", "--json", "--tag", "t1")
        self.assertEqual([j["job"] for j in reply["jobs"]], ["a-done", "c-dead"])
        _, reply = self.call("list", "--json", "--limit", "3")  # the newest three folders: c-dead, d-broken, e-empty
        self.assertEqual(([j["job"] for j in reply["jobs"]], reply["unreadable"]), (["c-dead"], ["d-broken"]))

    def test_cleanup_removes_a_finished_job_and_is_idempotent(self):
        d = self.make_job(status="done", ended=cr.now())
        code, reply = self.call("cleanup", "job1")
        self.assertEqual((code, reply["removed"], d.exists()), (0, True, False))
        _, reply = self.call("cleanup", "job1")
        self.assertEqual((reply["ok"], reply["removed"]), (True, False))
        _, reply = self.call("cleanup", "../jobs")
        self.assertEqual((reply["ok"], reply["removed"]), (True, False))
        self.assertTrue(self.jobs.exists())

    def test_cleanup_waits_for_a_supervisor_that_is_still_exiting(self):
        child = self.sleeper()
        d = self.make_job(status="done", ended=cr.now(), supervisor_pid=child.pid, supervisor_created=cr.process_created(child.pid))
        code, reply = self.call("cleanup", "job1")
        self.assertEqual((code, reply["error"]["code"], d.exists()), (1, "busy", True))

    def test_check_reports_the_account_gate_the_models_the_program_and_the_folder(self):
        program = self.tmp / "codex-test-program"
        program.write_text("x", encoding="utf-8")
        _, reply = self.call("check", "--codex-path", str(program))
        self.assertEqual(reply["account"], {"allowed": True, "reason": ""})
        self.assertEqual(reply["models"]["luna"], {"slug": "gpt-6-luna", "efforts": ["high", "medium"]})
        self.assertIsNone(reply["models"]["terra"])
        self.assertEqual((reply["codex_program"], reply["jobs_dir"], reply["jobs_dir_writable"], reply["identity_readable"]), (str(program), str(self.jobs), True, True))
        _, reply = self.call("check", "--codex-path", str(self.tmp / "missing"))
        self.assertIsNone(reply["codex_program"])
        (self.tmp / "home" / ".agent-rig").mkdir(parents=True)
        (self.tmp / "home" / ".agent-rig" / "account-allowlist.json").write_text("{bad", encoding="utf-8")
        _, reply = self.call("check")
        self.assertFalse(reply["account"]["allowed"])

    def test_the_reset_time_of_a_limit_becomes_an_epoch(self):
        ref = time.mktime((2026, 11, 5, 20, 0, 0, 0, 0, -1))
        self.assertEqual(cr.limit_reset_epoch("11:39 PM", ref), time.mktime((2026, 11, 5, 23, 39, 0, 0, 0, -1)))
        self.assertEqual(cr.limit_reset_epoch("8:00 AM", ref), time.mktime((2026, 11, 6, 8, 0, 0, 0, 0, -1)))
        self.assertEqual(cr.limit_reset_epoch("Nov 6th, 2026 8:00 AM", ref), time.mktime((2026, 11, 6, 8, 0, 0, 0, 0, -1)))
        for text in (None, "", "soon", "13:99 PM"):
            self.assertIsNone(cr.limit_reset_epoch(text, ref), text)
        self.make_job(status="limit", ended=ref, limit_reset="11:39 PM", error="usage limit")
        _, reply = self.call("status", "job1")
        self.assertEqual(reply["state"]["limit_reset_epoch"], time.mktime((2026, 11, 5, 23, 39, 0, 0, 0, -1)))

    def test_cancel_json_confirms_the_end_only_when_no_recorded_process_lives(self):
        d = self.make_job(status="cancelled", ended=cr.now())
        _, reply = self.call("cancel", "job1", "--json")
        self.assertTrue(reply["end_confirmed"])
        child = self.sleeper()
        state = cr.read_json(d / "state.json")
        state.update(codex_pid=child.pid, codex_created=cr.process_created(child.pid))
        cr.write_json(d / "state.json", state)
        _, reply = self.call("cancel", "job1", "--json")
        self.assertFalse(reply["end_confirmed"])
        self.assertTrue(reply["state"]["codex"]["alive"])


class NoRestartSwitchTest(FactoryCase):
    def supervise(self, **fields):
        d = self.make_job(status="starting", **fields)
        return d, cr.Supervisor(d)

    def test_a_factory_job_is_never_restarted_after_a_crash(self):
        d, sup = self.supervise(factory=True, run_seconds=900)
        with mock.patch.object(sup, "run_once", return_value=(None, 1)) as run_once:
            sup.run()
        state = cr.read_json(d / "state.json")
        self.assertEqual(run_once.call_count, 1)
        self.assertEqual((state["status"], state["restarts"], state["notes"]), ("blocked", 0, []))
        self.assertIn("exited with code 1 without a final report", state["error"])

    def test_a_factory_job_that_hangs_is_blocked_not_restarted(self):
        d, sup = self.supervise(factory=True, run_seconds=900)
        with mock.patch.object(sup, "run_once", return_value=("hung", None)) as run_once:
            sup.run()
        self.assertEqual(run_once.call_count, 1)
        self.assertEqual(cr.read_json(d / "state.json")["status"], "blocked")

    def test_a_factory_job_gets_no_follow_up_turn_for_a_malformed_report(self):
        d, sup = self.supervise(factory=True, run_seconds=900)

        def run_once(text):
            (d / "last.md").write_text("no status line", encoding="utf-8")
            sup.saw_turn_completed = True
            return None, 0

        with mock.patch.object(sup, "run_once", side_effect=run_once) as calls:
            sup.run()
        state = cr.read_json(d / "state.json")
        self.assertEqual((calls.call_count, state["status"], state["report_error"]), (1, "malformed", "missing STATUS line"))

    def test_the_usage_limit_of_a_factory_job_is_still_reported(self):
        d, sup = self.supervise(factory=True, run_seconds=900)

        def run_once(text):
            sup.error_text = "usage limit reached; try again at 11:39 PM."
            return None, 1

        with mock.patch.object(sup, "run_once", side_effect=run_once):
            sup.run()
        self.assertEqual((cr.read_json(d / "state.json")["status"], cr.read_json(d / "state.json")["limit_reset"]), ("limit", "11:39 PM"))

    def test_the_same_crash_of_an_interactive_job_is_restarted(self):
        d, sup = self.supervise()
        with mock.patch.object(sup, "run_once", return_value=(None, 1)) as run_once:
            sup.run()
        self.assertEqual(run_once.call_count, 1 + cr.MAX_RESTARTS)

    def test_a_flag_that_is_not_exactly_true_does_not_switch_restarts_off(self):
        for value in ("true", 1, "yes"):
            with self.subTest(value=value):
                _, sup = self.supervise(factory=value)
                self.assertEqual(sup.max_restarts(), cr.MAX_RESTARTS)
                shutil.rmtree(self.jobs / "job1")


class OrphanLimitTest(FactoryCase):
    def age_heartbeat(self, d, seconds):
        old = time.time() - seconds
        os.utime(d / "heartbeat", (old, old))

    def test_the_orphan_limit_of_a_factory_job_is_its_run_limit(self):
        d = self.make_job(status="starting", factory=True, run_seconds=90)
        self.assertEqual(cr.Supervisor(d).orphan_seconds(), 90)
        shutil.rmtree(d)
        d = self.make_job(status="starting")
        self.assertEqual(cr.Supervisor(d).orphan_seconds(), cr.ORPHAN_SECONDS)
        shutil.rmtree(d)
        d = self.make_job(status="starting", factory=True)
        self.assertEqual(cr.Supervisor(d).orphan_seconds(), cr.ORPHAN_SECONDS)

    def run_supervisor(self, d, command):
        sup = cr.Supervisor(d)
        sup.command = lambda resume_text=None: (command, "prompt")
        worker = threading.Thread(target=sup.run, daemon=True)
        worker.start()
        worker.join(JOB_STOP_TIMEOUT_SECONDS)
        if worker.is_alive():  # the limit did not stop the job: stop it from outside so that the test fails instead of hanging
            (d / "cancel").touch()
            worker.join(JOB_STOP_TIMEOUT_SECONDS)
        return cr.read_json(d / "state.json")

    def test_a_factory_job_past_its_run_limit_is_stopped_as_orphaned_with_its_whole_tree(self):
        pid_file = self.tmp / "child.pid"
        d = self.make_job(status="starting", factory=True, run_seconds=50)
        # The run limit passes once the test program has started its child: the clock jumps 100 s then.
        with mock.patch.dict(os.environ, {"FAKE_CODEX_CHILD_PID": str(pid_file), "FAKE_CODEX_WAIT": "1"}), \
                mock.patch.object(cr, "now", side_effect=lambda: time.time() + (100 if pid_file.exists() else 0)):
            state = self.run_supervisor(d, [sys.executable, "-I", str(FAKE_CODEX), "-o", str(d / "last.md")])
        self.assertEqual(state["status"], "orphaned")
        pid = int(pid_file.read_text(encoding="utf-8"))
        self.addCleanup(lambda: cr.pid_alive(pid) and cr.kill_pid(pid))
        deadline = time.monotonic() + 10
        while cr.pid_alive(pid) and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertFalse(cr.pid_alive(pid), "the detached child survived the orphaned job")

    def test_an_interactive_job_with_the_same_old_heartbeat_is_not_orphaned(self):
        d = self.make_job(status="starting")
        self.age_heartbeat(d, 100)
        state = self.run_supervisor(d, [sys.executable, "-I", str(FAKE_CODEX), "-o", str(d / "last.md")])
        self.assertEqual(state["status"], "done")

    def test_waiting_on_a_factory_job_does_not_feed_its_heartbeat_but_waiting_on_another_does(self):
        for name, fields, fed in (("factory", {"factory": True, "run_seconds": 60}, False), ("interactive", {}, True)):
            with self.subTest(job=name):
                d = self.make_job(name, status="running", supervisor_pid=os.getpid(), supervisor_created=cr.process_created(os.getpid()), **fields)
                self.age_heartbeat(d, 1000)
                stale = (d / "heartbeat").stat().st_mtime
                self.call_text("wait", name, "--interval", "0")
                self.assertEqual((d / "heartbeat").stat().st_mtime > stale, fed)


class IdentityTest(FactoryCase):
    def test_a_process_has_a_creation_time_near_its_start(self):
        child = self.sleeper()
        created = cr.process_created(child.pid)
        self.assertIsNotNone(created)
        self.assertLess(abs(created - time.time()), 60)
        self.assertIsNone(cr.process_created(2_000_000_000))
        self.assertIsNone(cr.process_created(None))

    def test_the_same_pid_with_another_creation_time_is_another_process(self):
        child = self.sleeper()
        real = cr.process_created(child.pid)
        self.assertTrue(cr.same_process(child.pid, real))
        self.assertTrue(cr.same_process(child.pid, real + cr.IDENTITY_TOLERANCE_SECONDS / 2))
        self.assertFalse(cr.same_process(child.pid, real - 1000))
        self.assertFalse(cr.same_process(child.pid, real + 1000))
        self.assertTrue(cr.same_process(child.pid, None), "a job from before identity was recorded is judged by its pid")
        self.assertTrue(cr.identity_alive(child.pid, real))
        self.assertFalse(cr.identity_alive(child.pid, real - 1000))
        self.assertTrue(cr.pid_alive(child.pid))

    def test_a_time_that_cannot_be_read_is_not_ours(self):
        child = self.sleeper()
        with mock.patch.object(cr, "process_created", return_value=None):
            self.assertFalse(cr.same_process(child.pid, 1.0))

    def test_kill_supervisor_leaves_a_process_with_another_creation_time_alone(self):
        child = self.sleeper()
        real = cr.process_created(child.pid)
        cr.kill_supervisor({"supervisor_pid": child.pid, "supervisor_created": real - 1000})
        self.assertIsNone(child.poll(), "a process that is not the recorded supervisor was killed")
        cr.kill_supervisor({"supervisor_pid": child.pid, "supervisor_created": real})
        child.wait(timeout=10)
        self.assertIsNotNone(child.poll())

    def test_wait_treats_a_reused_pid_as_a_dead_supervisor(self):
        child = self.sleeper()
        real = cr.process_created(child.pid)
        d = self.make_job(status="running", supervisor_pid=child.pid, supervisor_created=real - 1000)
        self.call_text("wait", "job1", "--interval", "0")
        state = cr.read_json(d / "state.json")
        self.assertEqual((state["status"], state["error"]), ("blocked", "supervisor process died"))
        d2 = self.make_job("job2", status="running", supervisor_pid=child.pid, supervisor_created=real)
        self.call_text("wait", "job2", "--interval", "0")
        self.assertEqual(cr.read_json(d2 / "state.json")["status"], "running")

    def test_cancel_never_kills_a_process_that_only_has_the_pid_of_the_supervisor(self):
        child = self.sleeper()
        real = cr.process_created(child.pid)
        d = self.make_job(status="running", supervisor_pid=child.pid, supervisor_created=real - 1000)
        clock = iter(range(0, 1000, 10))
        with mock.patch.object(cr, "now", side_effect=lambda: next(clock)), mock.patch.object(cr.time, "sleep"):
            code, reply = self.call("cancel", "job1", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(reply["state"]["status"], "cancelled")
        self.assertTrue(reply["end_confirmed"])
        self.assertIsNone(child.poll(), "the foreign process was killed")
        self.assertEqual(cr.read_json(d / "state.json")["status"], "cancelled")

    def test_the_supervisor_and_the_codex_process_record_their_identity(self):
        d = self.make_job(status="starting")
        sup = cr.Supervisor(d)
        sup.command = lambda resume_text=None: ([sys.executable, "-I", str(FAKE_CODEX), "-o", str(d / "last.md")], "prompt")
        seen = {}
        original = cr.process_job.start

        def start(cmd, **kw):
            proc, job = original(cmd, **kw)
            seen["pid"] = proc.pid
            return proc, job

        with mock.patch.object(cr.process_job, "start", side_effect=start):
            sup.run()
        state = cr.read_json(d / "state.json")
        self.assertEqual(state["supervisor_pid"], os.getpid())
        self.assertAlmostEqual(state["supervisor_created"], cr.process_created(os.getpid()), delta=cr.IDENTITY_TOLERANCE_SECONDS)
        self.assertEqual(state["codex_pid"], seen["pid"])
        self.assertIsNotNone(state["codex_created"])


class CodexProgramTest(FactoryCase):
    def test_the_program_of_a_job_is_the_one_named_in_its_state(self):
        d = self.make_job(status="starting", codex_path="C:/pinned/codex.exe")
        (d / "prompt.md").write_text("task", encoding="utf-8")
        with mock.patch.object(cr.shutil, "which", return_value="C:/path/codex.exe"):
            self.assertEqual(cr.Supervisor(d).command()[0][0], "C:/pinned/codex.exe")
            shutil.rmtree(d)
            d = self.make_job(status="starting")
            (d / "prompt.md").write_text("task", encoding="utf-8")
            self.assertEqual(cr.Supervisor(d).command()[0][0], "C:/path/codex.exe")


class PruningTest(FactoryCase):
    def test_a_finished_factory_job_is_not_pruned_by_age(self):
        old = cr.now() - (cr.KEEP_JOBS_DAYS * 86400 + 60)
        self.make_job("factory-done", status="done", updated=old, factory=True, run_seconds=60)
        self.make_job("plain-done", status="done", updated=old)
        cr.cleanup_old_jobs()
        self.assertEqual([p.name for p in self.jobs.iterdir()], ["factory-done"])


def codex_program(directory):
    """A program that stands in for `codex`: it runs fake_codex.py with the arguments it was given."""
    if os.name == "nt":
        program = directory / "codex-test-program.cmd"
        program.write_text(f'@echo off\r\n"{sys.executable}" -I "{FAKE_CODEX}" %*\r\n', encoding="utf-8")
    else:
        program = directory / "codex-test-program"
        program.write_text(f'#!/bin/sh\nexec "{sys.executable}" -I "{FAKE_CODEX}" "$@"\n', encoding="utf-8")
        program.chmod(0o755)
    return program


class EndToEndTest(unittest.TestCase):
    """The real command line, the real detached supervisor, a test program instead of codex."""

    def test_a_factory_job_runs_to_done_and_is_cleaned_up(self):
        tmp = Path(tempfile.mkdtemp(prefix="codex-run-e2e-")).resolve()
        self.addCleanup(shutil.rmtree, tmp, True)
        (tmp / "jobs").mkdir()
        (tmp / "work").mkdir()
        (tmp / "models_cache.json").write_text(json.dumps(LUNA_CACHE), encoding="utf-8")
        prompt = tmp / "prompt.md"
        prompt.write_text("do the task", encoding="utf-8")
        program = codex_program(tmp)
        env = {**os.environ, "CODEX_RUN_JOBS_DIR": str(tmp / "jobs"), "CODEX_RUN_MODELS_CACHE": str(tmp / "models_cache.json"),
               "USERPROFILE": str(tmp / "home"), "HOME": str(tmp / "home"), "CODEX_RUN_SESSIONS_DIR": str(tmp / "sessions")}
        log = tmp / "sessions" / "2026" / "01" / "01" / "rollout-test.jsonl"  # usage far under both caps
        log.parent.mkdir(parents=True)
        log.write_text(json.dumps({"timestamp": "2026-01-01T00:00:00.000Z", "type": "event_msg", "payload": {"type": "token_count", "rate_limits": {
            "limit_id": "codex", "secondary": {"used_percent": 1.0, "window_minutes": 10080, "resets_at": time.time() + 86400}}}}) + "\n", encoding="utf-8")

        def run(*argv):
            done = process_spawn.run([sys.executable, "-I", str(SCRIPT), *argv], capture_output=True, text=True, env=env, timeout=120)
            return done.returncode, json.loads(done.stdout)

        code, started = run("start", "--model", "luna", "--effort", "high", "--prompt-file", str(prompt), "--cwd", str(tmp / "work"),
                            "--factory", "--run-seconds", "600", "--tag", "exec-e2e", "--codex-path", str(program), "--json")
        self.assertEqual((code, started["ok"]), (0, True), started)
        job = started["job"]
        code, waited = run("wait", job, "--interval", "60", "--json")
        self.assertEqual((code, waited["state"]["status"], waited["final"]), (0, "done", True), waited)
        state = waited["state"]
        self.assertEqual((state["tag"], state["factory"], state["restarts"], state["error"]), ("exec-e2e", True, 0, None))
        self.assertIn("STATUS: done", Path(state["last_path"]).read_text(encoding="utf-8"))
        self.assertTrue(Path(state["events_path"]).exists())
        self.assertIsNotNone(state["supervisor"]["created"])
        deadline = time.monotonic() + 30
        while True:
            code, reply = run("cleanup", job)
            if code == 0 or reply["error"]["code"] != "busy" or time.monotonic() > deadline:
                break
            time.sleep(0.05)
        self.assertEqual((code, reply["removed"]), (0, True), reply)
        self.assertFalse((tmp / "jobs" / job).exists())


if __name__ == "__main__":
    unittest.main()
