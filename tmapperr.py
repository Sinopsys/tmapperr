#!/usr/bin/env python3
"""tmapperr — live map of the peers your torrent client is connected to.

Polls a torrent client (Transmission, qBittorrent or Deluge), geolocates every
peer with a local GeoIP database and serves a web page that draws the traffic
as arcs on a globe. Python standard library only; see README.md.
"""
import argparse
import datetime
import gzip
import ipaddress
import json
import mimetypes
import os
import shutil
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from clients import CLIENTS, ClientError
from mmdb import MMDB

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"

STATE_TTL = 1.5          # seconds a computed state is reused across browser tabs
HOME_TTL = 30 * 60       # seconds between re-checks of our own public address
PUBLIC_IP_SERVICES = (
    "https://api.ipify.org",
    "https://icanhazip.com",
    "https://ifconfig.me/ip",
)
GEOIP_URL = "https://download.db-ip.com/free/dbip-city-lite-{:%Y-%m}.mmdb.gz"


def fetch_geoip(dest):
    """Download the current DB-IP City Lite database (CC BY 4.0) to `dest`."""
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    this_month = datetime.date.today().replace(day=1)
    last_month = (this_month - datetime.timedelta(days=1)).replace(day=1)
    for month in (this_month, last_month):  # a new month's file can lag a few days
        url = GEOIP_URL.format(month)
        tmp = dest.with_suffix(".part")
        try:
            print(f"downloading {url}", flush=True)
            # the download host turns away urllib's default User-Agent
            req = urllib.request.Request(url, headers={"User-Agent": "tmapperr"})
            with urllib.request.urlopen(req, timeout=60) as resp, open(tmp, "wb") as out:
                shutil.copyfileobj(gzip.GzipFile(fileobj=resp), out, 1 << 20)
        except urllib.error.HTTPError as e:
            tmp.unlink(missing_ok=True)
            if e.code == 404:
                continue
            sys.exit(f"download failed: HTTP {e.code} for {url}")
        except OSError as e:
            tmp.unlink(missing_ok=True)
            sys.exit(f"download failed: {e}")
        os.replace(tmp, dest)
        print(f"saved {dest} ({dest.stat().st_size >> 20} MB)")
        return
    sys.exit("could not find a DB-IP City Lite download for this or last month")


class Geo:
    """IP -> city-level location, grouped so one city is one point on the map."""

    def __init__(self, path):
        self.db = MMDB(path)
        self.lock = threading.Lock()
        self.by_ip = {}       # ip -> place key or None
        self.places = {}      # key -> place dict (coordinates of the first record seen for it)

    def locate(self, ip):
        with self.lock:
            if ip in self.by_ip:
                return self.by_ip[ip]
            key = self._lookup(ip)
            if len(self.by_ip) > 200_000:
                self.by_ip.clear()
            self.by_ip[ip] = key
            return key

    def _lookup(self, ip):
        try:
            rec = self.db.lookup(ip)
        except ValueError:
            return None
        if not rec or "location" not in rec:
            return None
        loc = rec["location"]
        country = rec.get("country", {})
        cc = country.get("iso_code", "")
        # DB-IP appends a district in parentheses ("Moscow (Tsentralnyy ...)"): fold it into the city.
        city = rec.get("city", {}).get("names", {}).get("en", "").split(" (")[0].strip()
        key = f"{cc}|{city}"
        if key not in self.places:
            subs = rec.get("subdivisions") or [{}]
            self.places[key] = {
                "key": key,
                "lat": round(loc["latitude"], 4),
                "lng": round(loc["longitude"], 4),
                "city": city,
                "region": subs[0].get("names", {}).get("en", ""),
                "country": country.get("names", {}).get("en", ""),
                "cc": cc,
            }
        return key


class Home:
    """The point every arc starts or ends at: where the torrent client sits.

    In order of preference: a location pinned with --home, the external address
    the client reports about itself, the public address of this machine.
    """

    def __init__(self, geo, client, pinned=None):
        self.geo = geo
        self.client = client
        self.lock = threading.Lock()
        self.value = None
        self.checked = 0.0
        self.pinned_ip = None
        if pinned:
            try:
                self.pinned_ip = str(ipaddress.ip_address(pinned.strip()))
            except ValueError:
                parts = [p.strip() for p in pinned.split(",", 2)]
                try:
                    lat, lng = float(parts[0]), float(parts[1])
                except (ValueError, IndexError):
                    sys.exit(f'--home: expected an IP address or "lat,lon[,label]", got {pinned!r}')
                self.value = {"key": "home", "lat": lat, "lng": lng, "country": "", "cc": "", "ip": "",
                              "city": parts[2] if len(parts) > 2 else "Home"}
                self.checked = float("inf")

    def get(self):
        with self.lock:
            if time.time() - self.checked > HOME_TTL:
                self.checked = time.time()
                ip = self.pinned_ip or self._client_ip() or self._public_ip()
                key = self.geo.locate(ip) if ip else None
                if key:
                    self.value = dict(self.geo.places[key], ip=ip)
                elif self.value is None:
                    self.checked = time.time() - HOME_TTL + 60  # nothing yet: retry in a minute
            return self.value

    def _client_ip(self):
        try:
            ip = self.client.external_ip()
            return ip if ip and ipaddress.ip_address(ip).is_global else None
        except Exception:  # an optional nicety; any failure just means "ask elsewhere"
            return None

    @staticmethod
    def _public_ip():
        for url in PUBLIC_IP_SERVICES:
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "curl/8"})
                with urllib.request.urlopen(req, timeout=5) as resp:
                    ip = resp.read(64).decode().strip()
                ipaddress.ip_address(ip)
                return ip
            except (OSError, ValueError):
                continue
        return None


class State:
    def __init__(self, client, geo, home):
        self.client, self.geo, self.home = client, geo, home
        self.lock = threading.Lock()
        self.cached = None
        self.cached_at = 0.0

    def get(self):
        with self.lock:
            if self.cached is None or time.time() - self.cached_at > STATE_TTL:
                self.cached = json.dumps(self._build(), ensure_ascii=False, separators=(",", ":")).encode()
                self.cached_at = time.time()
            return self.cached

    def _build(self):
        base = {"ts": time.time(), "client": self.client.name}
        try:
            torrents = self.client.snapshot()
        except ClientError as e:
            return {**base, "ok": False, "error": str(e)}
        except Exception as e:  # client down, unreachable, odd reply — report it, keep serving
            return {**base, "ok": False, "error": f"{self.client.name} at {self.client.url}: {e}"}

        place_index, places, peers, listed = {}, [], [], []
        unlocated = 0
        for t in torrents:
            for p in t["peers"]:
                key = self.geo.locate(p["ip"])
                if key is None:
                    unlocated += 1
                    idx = -1
                else:
                    idx = place_index.get(key)
                    if idx is None:
                        idx = place_index[key] = len(places)
                        places.append(self.geo.places[key])
                peers.append({"t": t["id"], "l": idx, "a": p["ip"], "c": p["client"],
                              "d": p["down"], "u": p["up"], "p": round(p["progress"], 3)})
            if t["connected"] or t["down"] or t["up"] or t["state"] == "downloading":
                listed.append({"id": t["id"], "name": t["name"], "state": t["state"],
                               "down": t["down"], "up": t["up"], "pct": round(t["progress"], 4),
                               "peers": t["connected"], "size": t["size"]})
        return {
            **base,
            "ok": True,
            "home": self.home.get(),
            "totals": {
                "down": sum(t["down"] for t in torrents),
                "up": sum(t["up"] for t in torrents),
                "torrents": len(torrents),
                "unlocated": unlocated,
            },
            "torrents": listed,
            "places": places,
            "peers": peers,
        }


class Handler(BaseHTTPRequestHandler):
    server_version = "tmapperr"
    state = None       # set in main()
    allow_all = False

    def do_GET(self):
        if not self.allow_all and not self._client_is_local():
            return self._send(403, b"tmapperr serves private-network clients only (see --allow-all)\n", "text/plain")
        path = self.path.split("?", 1)[0]
        if path == "/api/state":
            return self._send(200, self.state.get(), "application/json; charset=utf-8", cache="no-store")
        rel = "index.html" if path == "/" else path.lstrip("/")
        target = (STATIC / rel).resolve()
        if STATIC not in target.parents or not target.is_file():
            return self._send(404, b"not found\n", "text/plain")
        ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith(("javascript", "json")):
            ctype += "; charset=utf-8"
        long_lived = rel.startswith(("vendor/", "img/"))
        self._send(200, target.read_bytes(), ctype, cache="public, max-age=604800" if long_lived else "no-cache")

    def _client_is_local(self):
        try:
            ip = ipaddress.ip_address(self.client_address[0])
        except ValueError:
            return False
        if ip.version == 6 and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        return ip.is_loopback or ip.is_private

    def _send(self, code, body, ctype, cache=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if cache:
            self.send_header("Cache-Control", cache)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, fmt, *args):  # log problems only, not every 2-second poll
        if len(args) > 1 and str(args[1])[:1] in "45":
            sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))


class Server(ThreadingHTTPServer):
    daemon_threads = True


def parse_args():
    env = os.environ.get
    p = argparse.ArgumentParser(
        prog="tmapperr", description="Live map of the peers your torrent client is connected to.",
        epilog="Every option can also be set through the environment variable shown next to it.")
    p.add_argument("--client", default=env("TMAPPERR_CLIENT", "transmission"), metavar="NAME",
                   help=f"torrent client: {', '.join(sorted(CLIENTS))} (default transmission) [TMAPPERR_CLIENT]")
    p.add_argument("--url", default=env("TMAPPERR_URL"),
                   help="where the client's API listens: host, host:port or a full URL "
                        "(default: 127.0.0.1 on the client's usual port) [TMAPPERR_URL]")
    p.add_argument("--user", default=env("TMAPPERR_USER"), help="client username [TMAPPERR_USER]")
    p.add_argument("--password", default=env("TMAPPERR_PASSWORD"),
                   help="client password; prefer the variable, arguments show up in `ps` [TMAPPERR_PASSWORD]")
    p.add_argument("--listen", default=env("TMAPPERR_LISTEN", "0.0.0.0:8787"), metavar="HOST:PORT",
                   help="address to serve the map on (default 0.0.0.0:8787) [TMAPPERR_LISTEN]")
    p.add_argument("--home", default=env("TMAPPERR_HOME"), metavar="IP | LAT,LON[,LABEL]",
                   help="where the torrent client sits on the map, when auto-detection gets it wrong [TMAPPERR_HOME]")
    p.add_argument("--geoip", default=env("TMAPPERR_GEOIP", str(ROOT / "data" / "dbip-city-lite.mmdb")),
                   metavar="PATH", help="city-level GeoIP database in MMDB format [TMAPPERR_GEOIP]")
    p.add_argument("--allow-all", action="store_true", default=env("TMAPPERR_ALLOW_ALL") == "1",
                   help="also answer browsers outside private networks [TMAPPERR_ALLOW_ALL=1]")
    p.add_argument("--fetch-geoip", action="store_true",
                   help="download the free DB-IP City Lite database to the --geoip path and exit")
    args = p.parse_args()
    if args.client not in CLIENTS:
        p.error(f"unknown client {args.client!r}; choose from {', '.join(sorted(CLIENTS))}")
    host, _, port = args.listen.rpartition(":")
    try:
        args.listen = (host.strip("[]") or "0.0.0.0", int(port))
    except ValueError:
        p.error(f"--listen: expected HOST:PORT, got {args.listen!r}")
    return args


def main():
    args = parse_args()
    if args.fetch_geoip:
        return fetch_geoip(args.geoip)
    if not Path(args.geoip).is_file():
        sys.exit(f"GeoIP database not found at {args.geoip}\n"
                 f"Run `{Path(sys.argv[0]).name} --fetch-geoip` to download DB-IP City Lite (about 125 MB), "
                 "or point --geoip at any city-level .mmdb file.")

    cls = CLIENTS[args.client]
    client = cls(args.url or f"127.0.0.1:{cls.default_port}", args.user, args.password)
    geo = Geo(args.geoip)
    Handler.state = State(client, geo, Home(geo, client, args.home))
    Handler.allow_all = args.allow_all
    mimetypes.add_type("application/geo+json", ".geojson")

    host, port = args.listen
    if ":" in host:
        Server.address_family = socket.AF_INET6
    server = Server((host, port), Handler)
    shown = f"[{host}]" if ":" in host else host
    print(f"tmapperr: serving http://{shown}:{port}/ — {client.name} at {client.url}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
