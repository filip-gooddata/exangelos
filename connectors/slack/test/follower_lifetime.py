"""Drive the installed connector while observing only processes started by this fixture."""
import fcntl
import os
from pathlib import Path
import sys
import time

from archive_validation import Wire, describe
from test_direct import CHANNEL, fixture
from test_source import database


def exercise(installed, home):
    root = home / 'profile/IndexedDB'
    root.mkdir(parents=True)
    database(root, fixture())
    tools = home / 'bin'
    tools.mkdir()
    wrapper = tools / 'python3'
    wrapper.write_text(f'''#!{sys.executable}
import fcntl, os, sys, tempfile, time
from pathlib import Path
if Path(sys.argv[1]).name == "notifications.py":
    home = Path(os.environ["HOME"])
    fd, marker = tempfile.mkstemp(dir=home, prefix="starting-")
    fcntl.flock(fd, fcntl.LOCK_EX)
    os.set_inheritable(fd, True)
    Path(marker).rename(home / Path(marker).name.replace("starting-", "follower-"))
    while (home / "hold-startup").exists():
        time.sleep(0.02)
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
''')
    wrapper.chmod(0o700)

    def followers():
        result = set()
        for marker in home.glob('follower-*'):
            with marker.open() as f:
                try:
                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    result.add(marker)
        return result

    def expect(count):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            live = followers()
            if len(live) == count:
                return live
            time.sleep(0.05)
        raise AssertionError(f'expected {count} live followers, found {len(followers())}')

    path = str(tools) + os.pathsep + os.environ['PATH']
    for stop in ('eof', 'terminate', 'kill', 'kill-at-start', 'interrupt'):
        with Wire(installed, home, path) as wire:
            wire.configure(dict(subscriptionAccess='persisted-cache', cacheRoot=str(root), notificationLog='enabled', pollIntervalMs='1000'))
            handle = describe(wire, CHANNEL)
            cursor = wire.chunk(wire.watch(handle))[0]['cursor']
            assert wire.receive()['exit']['_tag'] == 'Success'
            hold = home / 'hold-startup'
            if stop == 'kill-at-start':
                hold.touch()
            try:
                first = wire.watch(handle, cursor)
                wire.chunk(first)
                original = expect(1)
                second = wire.watch(handle, cursor)
                wire.chunk(second)
                both = expect(2)
                if stop == 'interrupt':
                    wire.send(dict(_tag='Interrupt', requestId=first))
                    assert wire.receive()['requestId'] == first
                    assert expect(1) == both - original
                    wire.handshake()
                    wire.send(dict(_tag='Interrupt', requestId=second))
                    assert wire.receive()['requestId'] == second
                elif stop == 'eof':
                    wire.p.stdin.close()
                    assert wire.p.wait(timeout=4) == 0
                elif stop == 'terminate':
                    wire.p.terminate()
                    wire.p.wait(timeout=4)
                else:
                    wire.p.kill()
                    wire.p.wait(timeout=4)
            finally:
                hold.unlink(missing_ok=True)
            expect(0)
