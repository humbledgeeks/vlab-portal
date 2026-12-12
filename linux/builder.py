#!/usr/bin/env python3
"""Runs LabBuilder builds for the portal, on the host. The portal's container has no access to LabBuilder.

The portal leaves one request at a time in data/build-requests/<build id>.json:
    {"blueprint": "lab_template", "lab": "lab_b1001_allen_template"}
A systemd path unit (set up by install.sh --labbuilder-vars) then starts this script. It checks the
request, runs LabBuilder's "make prep", "make build" and "make post", and writes to builds/<build id>/:
    status.json    state, current step and result
    progress.log   steps and play names only; safe to show to the lab's owner
    full.log       all Ansible output. It can contain passwords: the portal shows it to admins only

"builder.py --blueprints" is a service of its own, so that it doesn't wait for a build. It publishes the list of
blueprints (builds/blueprints.json) whenever they change, and saves or removes the custom blueprints that admins put
together in the portal (linux/composer.py), in LabBuilder's inventories/:
    data/blueprint-requests/<id>.json    {"action": "save", "spec": {...}, "replace": null or the name of the one to change}
                                         or {"action": "delete", "name": "lab_x"}
    builds/blueprint-results/<id>.json   {"ok": true} or {"error": "..."}

builds/ is mounted read-only in the container, and nothing in a request is trusted: the container must
not be able to run or overwrite anything on the host beyond building an existing blueprint and changing the
custom ones.

To stop a running build:  systemctl --user stop vlab-portal-builder
"""
import base64
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import composer

ROOT = Path(__file__).resolve().parent.parent
REQUESTS = ROOT / "data" / "build-requests"
BLUEPRINT_REQUESTS = ROOT / "data" / "blueprint-requests"
BUILDS = ROOT / "builds"
LABBUILDER = Path(os.environ.get("LABBUILDER_DIR", Path.home() / "LabBuilder")).resolve()
LAB_NAME = re.compile(r"lab_[A-Za-z0-9][A-Za-z0-9_.-]{0,60}")
BUILD_ID = re.compile(r"\d+-[0-9a-f]{8}")   # the portal's job id and a random part
BUILT_NAME = re.compile(r"lab_b\d+_[A-Za-z0-9_.-]+")   # the names the portal gives to new builds
REQUEST_ID = re.compile(r"[0-9a-f]{16}")
STEPS = ("prep", "build", "post")


class BuildError(Exception):
    """A problem to show to the user as it is."""


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def write_json(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(path)


class Build:
    def __init__(self, build_id):
        self.dir = BUILDS / build_id
        self.dir.mkdir()
        self.status = {"state": "running", "step": "check", "startedAt": now()}
        self.save()

    def save(self, **changes):
        self.status.update(changes)
        write_json(self.dir / "status.json", self.status)

    def progress(self, text):
        with open(self.dir / "progress.log", "a") as f:
            f.write(f"[{now()}] {text}\n")

    def finish(self, state, text):
        self.progress(text)
        self.save(state=state, finishedAt=now())


class Inbox:
    """A folder of requests that the container can write to. It could put a link in place of the folder or a file, to have
    this script read or remove something else on the host. So everything goes through the folder as it was opened."""
    def __init__(self, folder):
        if folder.is_symlink():
            folder.unlink()
        folder.mkdir(parents=True, exist_ok=True)
        self.fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)

    def names(self):
        return sorted(n for n in os.listdir(self.fd) if n.endswith(".json"))

    def read(self, name, limit):
        """The request as JSON. Raises OSError or ValueError."""
        # O_NONBLOCK: opening a pipe would wait forever
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self.fd)) as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise ValueError("not a file")
            try:
                return json.loads(f.read(limit))
            except RecursionError:
                raise ValueError("nested too deeply")

    def remove(self, name):
        try:
            os.unlink(name, dir_fd=self.fd)
        except FileNotFoundError:
            pass
        except OSError:   # a folder; under another name it no longer starts this script
            os.rename(name, f"{name}.{time.time_ns()}.ignored", src_dir_fd=self.fd, dst_dir_fd=self.fd)


def read_request(inbox, name):
    try:
        req = inbox.read(name, 4096)
        blueprint, lab = req["blueprint"], req["lab"]
    except (OSError, ValueError, KeyError, TypeError):
        raise BuildError("The build request is not valid.")
    for n in (blueprint, lab):
        if not isinstance(n, str) or not LAB_NAME.fullmatch(n):
            raise BuildError("The build request has an invalid lab or blueprint name.")
    # never build over a lab that exists
    if not BUILT_NAME.fullmatch(lab) or any(json.loads(f.read_text()).get("lab") == lab for f in BUILDS.glob("*/status.json")):
        raise BuildError(f"{lab} is not a name for a new lab.")
    return blueprint, lab


def find_blueprint(name):
    for folder in ("inventories", "inventories/priv"):   # the order LabBuilder's Makefile uses
        path = LABBUILDER / folder / f"{name}.yml"
        if path.is_file():
            return path
    raise BuildError(f"LabBuilder has no blueprint named {name}.")


def environment():
    # as in an activated venv: some LabBuilder tasks run "python3" from PATH
    return {**os.environ, "PATH": f"{LABBUILDER}/.venv/bin:{os.environ['PATH']}",
            "ANSIBLE_NOCOLOR": "1", "ANSIBLE_FORCE_COLOR": "0"}


def inspect(blueprint, lab):
    """What linux/blueprint-info.yml finds out about a blueprint, when built as this lab."""
    r = subprocess.run(
        [f"{LABBUILDER}/.venv/bin/ansible-playbook", str(ROOT / "linux" / "blueprint-info.yml"), "-i", str(blueprint),
         "-e", json.dumps({"lab_name": lab, "labbuilder": str(LABBUILDER)})],
        cwd=LABBUILDER, env=environment(), stdin=subprocess.DEVNULL, capture_output=True, text=True)
    found = re.search(r"INFO=([A-Za-z0-9+/=]+)", r.stdout)
    if r.returncode or not found:
        raise BuildError("LabBuilder can't read this blueprint.")
    return json.loads(base64.b64decode(found.group(1)))


def fixed_names(names, lab):
    """Names that would not be this lab's own, so another build would use them too."""
    fixed = [n for n in names["networks"] if n != lab and not n.startswith(lab + "_")]
    if names["datastore"] != lab:
        fixed.append(names["datastore"] or "(no datastore)")
    if names["prefix"] != lab + "_":
        fixed.append(f"VM name prefix '{names['prefix']}'")
    return fixed


def problem(info, lab):
    """Why a blueprint can't be built as this lab, or None."""
    fixed = fixed_names(info["names"], lab)
    if fixed:
        return f"It has fixed names that other labs would share: {', '.join(fixed)}."
    missing = [f for f in info["files"] if not (LABBUILDER / f).exists()]
    if missing:
        return f"Missing from LabBuilder: {', '.join(missing)}."
    return None


def check(blueprint, lab):
    why = problem(inspect(blueprint, lab), lab)
    if why:
        raise BuildError(f"{blueprint.stem} can't be built. {why}")


def fingerprint(*files):
    return [[f.stat().st_mtime_ns, f.stat().st_size] if f.exists() else None for f in files]


def publish_blueprints():
    """builds/blueprints.json: the blueprints the portal offers; builds/composer.json: what a custom one can have.
    Returns the blueprints' names and whether the list changed."""
    out = BUILDS / "blueprints.json"
    try:
        known = {b["name"]: b for b in json.loads(out.read_text())}
    except (OSError, ValueError):
        known = {}
    paths = {}
    for folder in ("inventories/priv", "inventories"):   # the second wins, as in LabBuilder's Makefile
        paths.update({p.stem: p for p in (LABBUILDER / folder).glob("lab_*.yml") if LAB_NAME.fullmatch(p.stem)})
    # LabBuilder runs these inside the lab they belong to; they are not labs of their own
    paths = {n: p for n, p in paths.items() if not n.endswith("_stage2") or custom_spec(p)}
    common = [ROOT / "linux" / "blueprint-info.yml"] + [LABBUILDER / f for f in ("defaults/main.yml", "vars/main.yml", "vars/secrets.yml")]

    def entry(name):
        path, lab = paths[name], "lab_b0_check"
        custom = custom_spec(path)
        key = fingerprint(path, *common)
        info = known.get(name, {})
        if info.get("key") != key:   # reading one takes a second or two; most have not changed
            try:
                info = inspect(path, lab)
            except BuildError as e:
                return {"name": name, "key": None, "vms": [], "problem": str(e), "custom": custom}
        return {"name": name, "key": key, "names": info["names"], "files": info["files"], "vms": info["vms"],
                "problem": problem(info, lab), "custom": custom}

    with ThreadPoolExecutor(4) as pool:
        blueprints = list(pool.map(entry, sorted(paths)))
    write_json(out, blueprints)
    write_json(BUILDS / "composer.json", composer.options(LABBUILDER))
    return list(paths), blueprints != list(known.values())


def publish_diagrams(names):
    """builds/diagrams/: LabBuilder's pictures of the blueprints. One without a picture gets it from "make diagram"."""
    diagrams = BUILDS / "diagrams"
    diagrams.mkdir(exist_ok=True)
    for name in names:
        src, dst = LABBUILDER / "diagrams" / f"{name}.png", diagrams / f"{name}.png"
        if not src.is_file():
            try:   # the name matches LAB_NAME, so it is safe in the shell line make runs
                subprocess.run(["make", "--no-print-directory", "diagram", name], cwd=LABBUILDER, env=environment(),
                               stdin=subprocess.DEVNULL, timeout=180)
            except subprocess.TimeoutExpired:
                print(f"{name}: drawing the diagram took too long", file=sys.stderr)
        if src.is_file() and (not dst.exists() or dst.stat().st_mtime < src.stat().st_mtime):
            shutil.copyfile(src, dst)   # not copy2: the container can't read a file with the original's SELinux label


def custom_spec(path):
    """The spec of a blueprint made in the portal; None for LabBuilder's own and the ones made by hand."""
    return None if path.is_symlink() else composer.read_spec(path)


def custom_path(name):
    """Where the custom blueprint of this name is, or None. Earlier versions of the portal saved them in inventories/priv/."""
    try:
        path = find_blueprint(name)
    except BuildError:
        return None
    return path if custom_spec(path) is not None else None


def name_taken(name):
    """Whether LabBuilder has something of this name. Git also knows the blueprints left out of this checkout."""
    files = [LABBUILDER / f for f in (f"inventories/{name}.yml", f"inventories/priv/{name}.yml", f"diagrams/{name}.png", f"diagrams/{name}.drawio")]
    return any(p.exists() or p.is_symlink() for p in files) or bool(subprocess.run(
        ["git", "ls-files", "--", f"inventories/{name}.yml"], cwd=LABBUILDER, stdin=subprocess.DEVNULL, capture_output=True).stdout)


def change_blueprint(req):
    """Saves, renames or removes a custom blueprint. Never touches any other."""
    if not isinstance(req, dict) or req.get("action") not in ("save", "delete"):
        raise composer.SpecError("The request is not valid.")
    saving = req["action"] == "save"
    spec = composer.validate(req.get("spec"), composer.options(LABBUILDER)) if saving else None
    old = req.get("replace") if saving else req.get("name")   # the custom blueprint to change; None for a new one
    old_path = None
    if old is not None or not saving:
        if not isinstance(old, str) or not composer.NAME.fullmatch(old):
            raise composer.SpecError("The blueprint name is not valid.")
        old_path = custom_path(old)
        if not old_path:
            raise composer.SpecError(f"There is no custom lab named {old}.")
    path = None
    if saving:
        name = spec["name"]
        if name != old:
            if custom_path(name):
                raise composer.SpecError(f"There already is a custom lab named {name}.")
            if name_taken(name):
                raise composer.SpecError(f"LabBuilder already uses the name {name}. Pick another one.")
        path = LABBUILDER / "inventories" / f"{name}.yml"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(composer.text(spec))
        tmp.replace(path)
    if old_path:
        if old_path != path:
            old_path.unlink()
        # the old pictures; a new one is drawn next
        for p in (LABBUILDER / "diagrams" / f"{old}.png", LABBUILDER / "diagrams" / f"{old}.drawio", BUILDS / "diagrams" / f"{old}.png"):
            p.unlink(missing_ok=True)


def blueprint_requests(inbox):
    """Carries out the waiting requests. Returns {result file: result}; the portal gets them once the list is up to date."""
    results = {}
    for name in inbox.names():
        try:
            change_blueprint(inbox.read(name, 65536))
            result = {"ok": True}
        except composer.SpecError as e:
            result = {"error": str(e)}
        except (OSError, ValueError) as e:
            print(f"{name!r}: {type(e).__name__}: {e}", file=sys.stderr)
            result = {"error": "LabBuilder's blueprint could not be changed. See journalctl --user -u vlab-portal-blueprints"}
        inbox.remove(name)
        if REQUEST_ID.fullmatch(name[:-5]):
            results[BUILDS / "blueprint-results" / name] = result
    return results


def blueprints_main():
    inbox = Inbox(BLUEPRINT_REQUESTS)
    (BUILDS / "blueprint-results").mkdir(exist_ok=True)
    for old in (BUILDS / "blueprint-results").glob("*.json"):
        if old.stat().st_mtime < time.time() - 3600:
            old.unlink()
    while True:   # again after a change: one made meanwhile doesn't start this service
        results = blueprint_requests(inbox)
        names, changed = publish_blueprints()
        for file, result in results.items():
            write_json(file, result)
        publish_diagrams(names)
        if not changed and not inbox.names():
            break


def run_step(build, step, blueprint, lab):
    build.save(step=step)
    build.progress(f"{step}: started")
    play = None
    with open(build.dir / "full.log", "a") as log:
        log.write(f"\n===== make {step} {blueprint}  ({lab})  {now()}\n")
        log.flush()
        # both names match LAB_NAME, so they are safe in the shell line make runs
        p = subprocess.Popen(["make", "--no-print-directory", step, blueprint, f"args=-e lab_name={lab}"],
                             cwd=LABBUILDER, env=environment(), stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        for line in p.stdout:
            log.write(line)
            log.flush()
            # a play counts once it has a task: plays without hosts in this blueprint are skipped
            if line.startswith("PLAY ["):
                play = line[6:].rsplit("]", 1)[0]
            elif line.startswith("TASK [") and play:
                build.progress(f"{step}: {play}")
                play = None
        code = p.wait()
    if code:
        raise BuildError(f"{step}: failed (exit code {code}). An admin can see the full log.")


def remove_work_files(lab):
    """What LabBuilder leaves on this host per VM: answer files with passwords, and ISOs made for one VM."""
    if not BUILT_NAME.fullmatch(lab):
        return
    for folder in (LABBUILDER / "files", *LABBUILDER.glob("roles/*/files")):
        for p in folder.glob(f"{lab}_*"):
            if p.is_dir() and not p.is_symlink():
                shutil.rmtree(p, ignore_errors=True)
            else:
                p.unlink(missing_ok=True)


def handle(inbox, name):
    build = Build(name[:-5])

    def stopped(*_):
        build.finish("failed", "The build was stopped. Parts of the lab may exist.")
        sys.exit(0)   # systemd ends LabBuilder's own processes
    before = signal.signal(signal.SIGTERM, stopped)
    lab = ""
    try:
        blueprint, lab = read_request(inbox, name)
        inbox.remove(name)
        build.save(lab=lab)
        build.progress(f"Building {lab} from {blueprint}")
        check(find_blueprint(blueprint), lab)
        for step in STEPS:
            run_step(build, step, blueprint, lab)
        build.finish("succeeded", f"{lab} is built.")
    except BuildError as e:
        build.finish("failed", str(e))
    except Exception as e:   # never leave the portal waiting for a build that has ended
        build.finish("failed", f"The build runner failed: {type(e).__name__}. See journalctl --user -u vlab-portal-builder")
        raise
    finally:   # also when stopped: sys.exit() passes through here
        signal.signal(signal.SIGTERM, before)
        remove_work_files(lab)
        inbox.remove(name)


def main():
    os.umask(0o077)
    inbox = Inbox(REQUESTS)
    BUILDS.mkdir(exist_ok=True)
    write_json(BUILDS / "runner.json", {"labbuilder": str(LABBUILDER)})   # tells the portal builds are available
    # builds cut off by a host restart or a crash
    for f in BUILDS.glob("*/status.json"):
        status = json.loads(f.read_text())
        if status["state"] == "running":
            with open(f.parent / "progress.log", "a") as log:
                log.write(f"[{now()}] The build was interrupted. Parts of the lab may exist.\n")
            write_json(f, {**status, "state": "failed", "finishedAt": now()})
            remove_work_files(status.get("lab", ""))
    while names := inbox.names():
        name = names[0]
        if BUILD_ID.fullmatch(name[:-5]) and not (BUILDS / name[:-5]).exists():
            handle(inbox, name)
        else:
            inbox.remove(name)   # not one of the portal's, or already built


if __name__ == "__main__":
    if sys.argv[1:] == ["--blueprints"]:
        os.umask(0o077)
        BUILDS.mkdir(exist_ok=True)
        blueprints_main()
    else:
        main()
