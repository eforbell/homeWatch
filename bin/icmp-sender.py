#!/usr/bin/env python3
"""Home Watch ICMP sender: one echo request per target per interval, one JSON line per event.

It uses unprivileged ICMP datagram sockets, so on Linux it needs net.ipv4.ping_group_range to cover its group
and no capabilities, which keeps it working under NoNewPrivileges. It uses the standard library only, and Home
Watch runs it with `python3 -I`.

Lines on stdout (docs/plan-phase-1.md, "The sender"):
  {"k":"start", "session", "wall", "mono", "targets":[{"label","address"}]}
  {"k":"send",  "target", "seq", "wall", "mono", "ok":true}        or "ok":false with "errno"
  {"k":"reply", "target", "seq", "wall", "mono", "rtt_ms"}          plus "dup":true for a repeat reply
  {"k":"stray", "target", "wall", "mono"}                           a reply with no matching outstanding send,
                                                                    including one arriving after the horizon
  {"k":"skip",  "target", "from_wall", "to_wall", "missed"}         send slots skipped after a pause
  {"k":"recv_error", "target", "errno", "wall", "mono"}
  {"k":"tick",  "wall", "mono"}                                     every second, whatever else happened

wall is epoch seconds and mono is CLOCK_MONOTONIC seconds, both taken in this process. rtt_ms is the
reply's monotonic arrival minus the send's monotonic time.

A tick is a watermark: every reply that arrived before its mono has already been reported, and every send
older than the horizon at that mono has been dropped, so a later reply to it is a stray.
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
# Payload: magic, session nonce, target index, full 32-bit sequence. The reply echoes it, so a reply is matched
# to its send exactly. Replies meant for an earlier sender process (another session), or for another target
# (macOS can deliver one reply to every datagram ICMP socket), are never mistaken for ours.
PAYLOAD = struct.Struct("!2sIHI")
RECEIVE_BATCH = 64  # replies read per socket per pass, so a flood can't starve sends and ticks


def checksum(data):
    if len(data) % 2:
        data += b"\0"
    total = sum(struct.unpack("!%dH" % (len(data) // 2), data))
    total = (total >> 16) + (total & 0xFFFF)
    total += total >> 16
    return ~total & 0xFFFF


def echo_request(ident, seq, session, index):
    payload = PAYLOAD.pack(MAGIC, session, index, seq & 0xFFFFFFFF)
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
    def __init__(self, label, address, session, index):
        self.label = label
        self.index = index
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
        packet = echo_request(self.ident, seq, self.session, self.index)
        wall, mono = time.time(), time.monotonic()
        try:
            self.sock.sendto(packet, (self.address, 0))
        except OSError as error:
            name = errno_name(error)
            emit({"k": "send", "target": self.label, "seq": seq, "wall": wall, "mono": mono, "ok": False, "errno": name})
            return
        self.outstanding[seq] = mono
        emit({"k": "send", "target": self.label, "seq": seq, "wall": wall, "mono": mono, "ok": True})

    def receive(self, horizon, limit=RECEIVE_BATCH):
        """Reads up to `limit` queued replies (all of them when limit is None). Returns True if more may wait."""
        count = 0
        while limit is None or count < limit:
            count += 1
            try:
                data, source = self.sock.recvfrom(2048)
            except BlockingIOError:
                return False
            except OSError as error:
                emit({"k": "recv_error", "target": self.label, "errno": errno_name(error),
                      "wall": time.time(), "mono": time.monotonic()})
                return False
            wall, mono = time.time(), time.monotonic()
            if source[0] != self.address:
                continue
            parsed = parse_reply(data)
            if parsed is None:
                continue
            kind, ident, wire_seq, payload = parsed
            if kind != ECHO_REPLY or ident not in self.accepted_idents() or len(payload) < PAYLOAD.size:
                continue
            magic, session, index, seq = PAYLOAD.unpack(payload[:PAYLOAD.size])
            if magic != MAGIC or session != self.session or index != self.index or wire_seq != seq & 0xFFFF:
                continue
            if seq in self.outstanding and mono - self.outstanding[seq] > horizon:
                # Past the horizon on the unrounded clock: the send is lost, whatever tick comes next.
                del self.outstanding[seq]
                emit({"k": "stray", "target": self.label, "wall": wall, "mono": mono})
            elif seq in self.outstanding:
                sent = self.outstanding.pop(seq)
                self.replied[seq] = mono
                emit({"k": "reply", "target": self.label, "seq": seq, "wall": wall, "mono": mono,
                      "rtt_ms": round((mono - sent) * 1000, 3)})
            elif seq in self.replied:
                emit({"k": "reply", "target": self.label, "seq": seq, "wall": wall, "mono": mono, "dup": True})
            else:
                emit({"k": "stray", "target": self.label, "wall": wall, "mono": mono})
        return True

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
    parser.add_argument("--horizon", type=float, default=120.0, help="seconds a send waits for its reply")
    args = parser.parse_args(argv)
    if not (0.2 <= args.interval <= 60 and 0 <= args.stagger < args.interval and 1 <= args.horizon <= 600):
        parser.error("interval must be 0.2-60 s, stagger under the interval, horizon 1-600 s")
    labels = [label for label, _ in args.target]
    if len(set(labels)) != len(labels):
        parser.error("target labels must be unique")

    session = int.from_bytes(os.urandom(4), "big")
    try:
        targets = [Target(label, address, session, i) for i, (label, address) in enumerate(args.target)]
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

    # Before a tick: read the replies already queued, so the watermark doesn't pass one that had arrived. A
    # reply's arrival time is when this process reads it (the main loop keeps that prompt: select wakes as soon
    # as a socket is readable). The drain has a time budget, so a flood can't starve ticks; anything left is read
    # next pass, with its read time as its arrival, which keeps the horizon rule consistent.
    def drain(budget=0.5):
        deadline = time.monotonic() + budget
        pending = list(targets)
        while pending and time.monotonic() < deadline:
            pending = [t for t in pending if t.receive(args.horizon)]

    while True:
        now = time.monotonic()
        for i, target in enumerate(targets):
            if now >= next_send[i]:
                due = next_send[i]
                target.send()
                next_send[i] += args.interval
                # Suspended or starved past a whole interval: skip to this target's next slot on its own phase,
                # so targets keep their stagger. Skipped slots were never sent and use no sequence numbers;
                # they are reported, so the collector can mark that time unmeasured for this target.
                # The unmeasured span starts at `due`, the slot that should have been sent: the send just made
                # for it went out late, at `now`.
                if next_send[i] <= now:
                    missed = int((now - next_send[i]) // args.interval) + 1
                    wall_now = time.time()
                    emit({"k": "skip", "target": target.label, "missed": missed,
                          "from_wall": wall_now - (now - due), "to_wall": wall_now})
                    next_send[i] += missed * args.interval
        if now >= next_tick:
            # The watermark's time (both clocks, together) is fixed first; then queued replies are reported before it.
            tick_mono, tick_wall = time.monotonic(), time.time()
            drain()
            for target in targets:
                target.expire(tick_mono, args.horizon)
            emit({"k": "tick", "wall": tick_wall, "mono": tick_mono})
            next_tick += 1.0
            if next_tick <= tick_mono:
                next_tick = tick_mono + 1.0
        timeout = max(0.0, min(min(next_send), next_tick) - time.monotonic())
        readable, _, _ = select.select(list(by_socket), [], [], timeout)
        for sock in readable:
            by_socket[sock].receive(args.horizon)


if __name__ == "__main__":
    sys.exit(main())
