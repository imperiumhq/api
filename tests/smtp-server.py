import argparse
import asyncio
import base64
import json
import ssl
import sys

args = argparse.ArgumentParser()
args.add_argument("--host", default="127.0.0.1")
args.add_argument("--port", type=int, default=0)
args.add_argument("--mode", choices=["starttls", "tls", "none", "silent"], default="starttls")
args.add_argument("--cert")
args.add_argument("--key")
args.add_argument("--user", default="")
args.add_argument("--password", default="")
o = args.parse_args()

ctx = None
if o.cert:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(o.cert, o.key)


def out(**event):
    print(json.dumps(event), flush=True)


async def start_tls(reader, writer):
    if hasattr(writer, "start_tls"):
        return await writer.start_tls(ctx)
    old = writer.transport
    new = await asyncio.get_running_loop().start_tls(old, old.get_protocol(), ctx, server_side=True)
    writer._transport = new
    reader._transport = new


async def client(reader, writer):
    if o.mode == "silent":
        await asyncio.sleep(3600)
    state = {"tls": o.mode == "tls", "auth": None, "from": None, "to": [], "commands": []}

    async def say(line):
        writer.write(line.encode() + b"\r\n")
        await writer.drain()

    async def line():
        raw = await reader.readline()
        if not raw:
            raise ConnectionError
        return raw.decode("utf-8", "replace").rstrip("\r\n")

    try:
        await say("220 lab ESMTP")
        while True:
            cmd = await line()
            verb = cmd.split(" ")[0].upper()
            state["commands"].append(verb)
            if verb == "EHLO":
                extra = ["250-lab"]
                if o.mode == "starttls" and not state["tls"]:
                    extra.append("250-STARTTLS")
                if o.user and state["tls"]:
                    extra.append("250-AUTH PLAIN LOGIN")
                for e in extra:
                    await say(e)
                await say("250 8BITMIME")
            elif verb == "STARTTLS" and ctx:
                await say("220 go")
                await start_tls(reader, writer)
                state["tls"] = True
            elif verb == "AUTH":
                got = base64.b64decode(cmd.split(" ")[2]).decode().split("\0")
                if got[1:] == [o.user, o.password]:
                    state["auth"] = got[1]
                    await say("235 welcome")
                else:
                    out(event="refused", user=got[1])
                    await say("535 5.7.8 wrong username or password")
            elif verb == "MAIL":
                if o.user and not state["auth"]:
                    await say("530 sign in first")
                    continue
                state["from"] = cmd[10:]
                await say("250 ok")
            elif verb == "RCPT":
                if "refused@" in cmd:
                    await say("550 5.1.1 no such mailbox")
                    continue
                state["to"].append(cmd[8:])
                await say("250 ok")
            elif verb == "DATA":
                await say("354 go on")
                body = []
                while (text := await line()) != ".":
                    body.append(text)
                out(event="mail", data="\n".join(body), **state)
                await say("250 queued")
            elif verb == "QUIT":
                await say("221 bye")
                break
            else:
                await say("250 ok")
    except (ConnectionError, ssl.SSLError, asyncio.IncompleteReadError) as e:
        out(event="dropped", tls=state["tls"], reason=type(e).__name__)
    finally:
        writer.close()


async def main():
    server = await asyncio.start_server(client, o.host, o.port, ssl=ctx if o.mode == "tls" else None)
    out(event="listening", port=server.sockets[0].getsockname()[1])
    await server.serve_forever()


try:
    asyncio.run(main())
except KeyboardInterrupt:
    sys.exit(0)
