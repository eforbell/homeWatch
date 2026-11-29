#!/usr/bin/env python3
"""Home Watch ICMP sender: one echo request per target per interval, one JSON line per event.

It uses unprivileged ICMP datagram sockets, so on Linux it needs net.ipv4.ping_group_range to cover its group
and no capabilities, which keeps it working under NoNewPrivileges. It uses the standard library only, and Home
Watch runs it with `python3 -I`.

Lines on stdout (docs/plan-phase-1.md, "The sender"):
  {"k":"start", "session", "wall", "mono", "targets":[{"label","address"}]}
  {"k":"send",  "target", "seq", "wall", "mono", "ok":true}        or "ok":false with "errno"
  {"k":"reply", "target", "seq", "wall", "mono", "rtt_ms"}          plus "dup":true for a repeat reply
  {"k":"stray", "target", "wall", "mono"}                           a reply with no matching outstanding send
  {"k":"recv_error", "target", "errno", "wall", "mono"}
  {"k":"tick",  "wall", "mono"}                                     every second, whatever else happened

wall is epoch seconds and mono is CLOCK_MONOTONIC seconds, both taken in this process. rtt_ms is the
reply's monotonic arrival minus the send's monotonic time.
"""

import argparse
import ipaddress
import json
import os
import select
import signal
import socket
import struct
import sys
import time

ECHO_REQUEST = 8
ECHO_REPLY = 0
MAGIC = b"HW"
# Payload: magic, session nonce, full 32-bit sequence. The reply echoes it, so a reply is matched to its send
# exactly, and replies meant for an earlier sender process (another session) are never mistaken for ours.
PAYLOAD = struct.Struct("!2sII")


def checksum(data):
    if len(data) % 2:
        data += b"\0"
    total = sum(struct.unpack("!%dH" % (len(data) // 2), data))
    total = (total >> 16) + (total & 0xFFFF)
    total += total >> 16
    return ~total & 0xFFFF


def echo_request(ident, seq, session):
    payload = PAYLOAD.pack(MAGIC, session, seq & 0xFFFFFFFF)
    wire_seq = seq & 0xFFFF
    header = struct.pack("!BBHHH", ECHO_REQUEST, 0, 0, ident, wire_seq)
    return struct.pack("!BBHHH", ECHO_REQUEST, 0, checksum(header + payload), ident, wire_seq) + payload


def parse_reply(data):
    """Returns (type, ident, wire_seq, payload) or None. macOS includes the IP header; Linux does not."""
    if len(data) >= 20 and data[0] >> 4 == 4:
        header_len = (data[0] & 0x0F) * 4
        if len(data) >= header_len + 8:
            data = data[header_len:]
    if len(data) < 8:
        return None
    kind, _code, _sum, ident, wire_seq = struct.unpack("!BBHHH", data[:8])
    return kind, ident, wire_seq, data[8:]


def emit(record):
    try:
        sys.stdout.write(json.dumps(record, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        # The collector went away: nobody is reading, so there is nothing left to do.
        os._exit(0)


def parse_target(value):
    label, sep, address = value.partition("=")
    if not sep or not label or len(label) > 64 or not all(c.isalnum() or c in "-_." for c in label):
        raise argparse.ArgumentTypeError("targets look like label=IPv4, for example lan-gateway=192.168.1.1")
    try:
        parsed = ipaddress.IPv4Address(address)
    except ValueError:
        raise argparse.ArgumentTypeError("'%s' is not an IPv4 address" % address)
    return label, str(parsed)


class Target:
    def __init__(self, label, address, session):
        self.label = label
        self.address = address
        self.session = session
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP)
        self.sock.setblocking(False)
        # Linux replaces the identifier with the socket's own port and delivers only this socket's replies.
        # macOS keeps ours, so a reply is accepted when it carries either.
        self.ident = os.getpid() & 0xFFFF
        self.seq = 0
        self.outstanding = {}  # seq -> send monotonic time, kept for the horizon
        self.replied = {}      # seq -> monotonic time of the first reply, kept for the horizon (duplicates)

    def accepted_idents(self):
        try:
            port = self.sock.getsockname()[1]
        except OSError:
            port = None
        return {self.ident, port}

    def send(self):
        self.seq += 1
        seq = self.seq
        packet = echo_request(self.ident, seq, self.session)
        wall, mono = time.time(), time.monotonic()
        try:
            self.sock.sendto(packet, (self.address, 0))
        except OSError as error:
            name = errno_name(error)
            emit({"k": "send", "target": self.label, "seq": seq, "wall": wall, "mono": mono, "ok": False, "errno": name})
            return
        self.outstanding[seq] = mono
        emit({"k": "send", "target": self.label, "seq": seq, "wall": wall, "mono": mono, "ok": True})

    def receive(self):
        while True:
            try:
                data, source = self.sock.recvfrom(2048)
            except BlockingIOError:
                return
            except OSError as error:
                emit({"k": "recv_error", "target": self.label, "errno": errno_name(error),
                      "wall": time.time(), "mono": time.monotonic()})
                return
            wall, mono = time.time(), time.monotonic()
            if source[0] != self.address:
                continue
            parsed = parse_reply(data)
            if parsed is None:
                continue
            kind, ident, _wire_seq, payload = parsed
            if kind != ECHO_REPLY or ident not in self.accepted_idents() or len(payload) < PAYLOAD.size:
                continue
            magic, session, seq = PAYLOAD.unpack(payload[:PAYLOAD.size])
            if magic != MAGIC or session != self.session:
                continue
            if seq in self.outstanding:
                sent = self.outstanding.pop(seq)
                self.replied[seq] = mono
                emit({"k": "reply", "target": self.label, "seq": seq, "wall": wall, "mono": mono,
                      "rtt_ms": round((mono - sent) * 1000, 3)})
            elif seq in self.replied:
                emit({"k": "reply", "target": self.label, "seq": seq, "wall": wall, "mono": mono, "dup": True})
            else:
                emit({"k": "stray", "target": self.label, "wall": wall, "mono": mono})

    def expire(self, now, horizon):
        for table in (self.outstanding, self.replied):
            for seq in [seq for seq, at in table.items() if now - at > horizon]:
                del table[seq]


def errno_name(error):
    import errno
    return errno.errorcode.get(error.errno, str(error.errno)) if error.errno is not None else type(error).__name__


def main(argv=None):
    parser = argparse.ArgumentParser(description="Home Watch ICMP sender")
    parser.add_argument("--target", action="append", type=parse_target, required=True, metavar="LABEL=IPV4")
    parser.add_argument("--interval", type=float, default=1.0, help="seconds between sends per target")
    parser.add_argument("--stagger", type=float, default=0.2, help="seconds between targets' send times")
    parser.add_argument("--horizon", type=float, default=90.0, help="seconds a send waits for its reply")
    args = parser.parse_args(argv)
    if not (0.2 <= args.interval <= 60 and 0 <= args.stagger < args.interval and 1 <= args.horizon <= 600):
        parser.error("interval must be 0.2-60 s, stagger under the interval, horizon 1-600 s")
    labels = [label for label, _ in args.target]
    if len(set(labels)) != len(labels):
        parser.error("target labels must be unique")

    session = int.from_bytes(os.urandom(4), "big")
    try:
        targets = [Target(label, address, session) for label, address in args.target]
    except OSError as error:
        # EACCES/EPERM: ping_group_range doesn't cover this process's group.
        sys.stderr.write("icmp-sender: cannot open an ICMP socket: %s\n" % error)
        return 3

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))

    start = time.monotonic()
    emit({"k": "start", "session": session, "wall": time.time(), "mono": start,
          "targets": [{"label": t.label, "address": t.address} for t in targets]})
    next_send = [start + i * args.stagger for i in range(len(targets))]
    next_tick = start + 1.0
    by_socket = {t.sock: t for t in targets}

    while True:
        now = time.monotonic()
        for i, target in enumerate(targets):
            if now >= next_send[i]:
                target.send()
                next_send[i] += args.interval
                # Suspended or starved past a whole interval: skip ahead instead of bursting the missed sends.
                # Skipped sends were never sent, so they use no sequence numbers.
                if next_send[i] <= now:
                    next_send[i] = now + args.interval
        if now >= next_tick:
            emit({"k": "tick", "wall": time.time(), "mono": now})
            for target in targets:
                target.expire(now, args.horizon)
            next_tick += 1.0
            if next_tick <= now:
                next_tick = now + 1.0
        timeout = max(0.0, min(min(next_send), next_tick) - time.monotonic())
        readable, _, _ = select.select(list(by_socket), [], [], timeout)
        for sock in readable:
            by_socket[sock].receive()


if __name__ == "__main__":
    sys.exit(main())
