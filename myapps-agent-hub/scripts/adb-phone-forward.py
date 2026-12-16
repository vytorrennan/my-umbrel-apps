#!/usr/bin/env python3
"""Forward 127.0.0.1:5038 to the Umbrel host's ADB server (100.109.123.8:5037).

dev-machine's tailscaled runs in userspace mode and reaches the tailnet only
through its SOCKS5 proxy on localhost:1055, which adb cannot use. This relays
each local connection through that proxy. Runs under supervisord
(program adb-phone-forward).
"""
import asyncio
import ipaddress

LISTEN = ("127.0.0.1", 5038)
SOCKS = ("127.0.0.1", 1055)
TARGET = ("100.109.123.8", 5037)


async def pipe(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle(client_r, client_w):
    try:
        r, w = await asyncio.open_connection(*SOCKS)
        w.write(b"\x05\x01\x00")
        await w.drain()
        if await r.readexactly(2) != b"\x05\x00":
            raise ConnectionError("SOCKS auth refused")
        w.write(b"\x05\x01\x00\x01" + ipaddress.IPv4Address(TARGET[0]).packed
                + TARGET[1].to_bytes(2, "big"))
        await w.drain()
        reply = await r.readexactly(10)
        if reply[1] != 0:
            raise ConnectionError(f"SOCKS connect failed ({reply[1]})")
    except Exception:
        client_w.close()
        return
    await asyncio.gather(pipe(client_r, w), pipe(r, client_w))


async def main():
    server = await asyncio.start_server(handle, *LISTEN, reuse_address=True)
    async with server:
        await server.serve_forever()


asyncio.run(main())
