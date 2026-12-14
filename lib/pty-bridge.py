#!/usr/bin/env python3
"""Run one command on a pty and bridge it to plain pipes.

    pty-bridge.py <cols> <rows> -- <command> [args...]

stdin  -> the pty (keystrokes, raw bytes)
stdout <- the pty (terminal output, raw bytes)
fd 3   -> resize requests, one "<cols> <rows>\\n" per line

`herdr terminal attach` is a real terminal client: it wants a tty to set modes
on and to read keys from. Node has no pty of its own and a native addon is a
build step on every box, so lib/term.js runs this instead. Exits with the
command's status; closing stdin (or SIGTERM) hangs the command up.
"""
import fcntl
import os
import select
import signal
import struct
import sys
import termios


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def write_all(fd, data):
    while data:
        try:
            n = os.write(fd, data)
        except InterruptedError:
            continue
        data = data[n:]


def main():
    try:
        cols, rows = int(sys.argv[1]), int(sys.argv[2])
        sep = sys.argv.index("--")
        cmd = sys.argv[sep + 1:]
        if not cmd:
            raise ValueError
    except (IndexError, ValueError):
        sys.stderr.write("usage: pty-bridge.py <cols> <rows> -- <command> [args...]\n")
        return 2

    master, slave = os.openpty()
    # sized before the command starts: it draws its first frame at this size
    set_size(master, max(1, cols), max(1, rows))
    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            for fd in (0, 1, 2):
                os.dup2(slave, fd)
            os.closerange(3, 256)
            os.execvp(cmd[0], cmd)
        except Exception as e:  # noqa: BLE001 - anything at all: report and die
            os.write(2, ("pty-bridge: %s\r\n" % e).encode())
        os._exit(127)
    os.close(slave)

    def hang_up(*_):
        try:
            os.kill(pid, signal.SIGHUP)
        except ProcessLookupError:
            pass

    signal.signal(signal.SIGTERM, hang_up)
    signal.signal(signal.SIGINT, hang_up)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

    try:
        os.fstat(3)
        ctl = 3
    except OSError:
        ctl = None
    watch = [master, 0] + ([ctl] if ctl is not None else [])
    ctl_buf = b""
    while True:
        try:
            ready, _, _ = select.select(watch, [], [])
        except InterruptedError:
            continue
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError:  # EIO: the command closed its side
                data = b""
            if not data:
                break
            try:
                write_all(1, data)
            except OSError:  # nobody is reading any more
                hang_up()
                break
        if 0 in ready:
            try:
                data = os.read(0, 65536)
            except OSError:
                data = b""
            if not data:  # the server went away: hang the command up
                watch.remove(0)
                hang_up()
            else:
                try:
                    write_all(master, data)
                except OSError:
                    break
        if ctl is not None and ctl in ready:
            try:
                data = os.read(ctl, 4096)
            except OSError:
                data = b""
            if not data:
                watch.remove(ctl)
                ctl = None
            else:
                ctl_buf += data
                *lines, ctl_buf = ctl_buf.split(b"\n")
                for line in lines:
                    try:
                        c, r = (int(x) for x in line.split())
                        if 0 < c <= 1000 and 0 < r <= 1000:
                            set_size(master, c, r)
                    except (ValueError, OSError):
                        pass

    try:
        _, status = os.waitpid(pid, 0)
        return os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
    except ChildProcessError:
        return 0


if __name__ == "__main__":
    sys.exit(main())
