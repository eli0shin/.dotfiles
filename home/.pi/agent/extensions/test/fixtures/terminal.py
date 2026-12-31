"""A terminal running one program: terminal.py <no-signal|signal> <argv...>.

Passes stdin to the program and its output to stdout. Killing this process makes
the terminal disappear. With no-signal the program isn't told by SIGHUP, because
the terminal isn't the one that controls it.
"""
import fcntl
import os
import select
import struct
import subprocess
import sys
import termios

master, slave = os.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))


def control():
    os.setsid()
    if sys.argv[1] == "signal":
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)


program = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, preexec_fn=control)
os.close(slave)
while True:
    readable, _, _ = select.select([master, 0], [], [])
    try:
        for source, target in ((master, 1), (0, master)):
            if source in readable:
                data = os.read(source, 65536)
                if not data:
                    raise OSError
                os.write(target, data)
    except OSError:
        break
os.close(master)
sys.exit(program.wait() & 0xFF)
