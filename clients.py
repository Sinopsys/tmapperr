"""Torrent client backends. Each one returns the same snapshot shape:

    [{"id": str, "name": str, "state": "downloading" | "seeding" | "paused",
      "down": bytes/s, "up": bytes/s, "progress": 0..1, "connected": int, "size": bytes,
      "peers": [{"ip": str, "client": str, "down": bytes/s, "up": bytes/s, "progress": 0..1}]}]

`down` is what we receive from a peer, `up` is what we send to it.
"""
import base64
import http.cookiejar
import json
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

TIMEOUT = 10


class ClientError(Exception):
    """A problem worth showing to the user as-is."""


def normalize_url(url, default_port, default_path=""):
    """Accept 'host', 'host:port' or a full URL; fill in what is missing."""
    explicit_scheme = "://" in url
    parts = urllib.parse.urlsplit(url if explicit_scheme else f"http://{url}")
    netloc = parts.netloc
    if not explicit_scheme and parts.port is None:
        netloc = f"{netloc}:{default_port}"
    path = parts.path.rstrip("/") or default_path
    return f"{parts.scheme}://{netloc}{path}"


def _http_hint(name, e):
    hints = {
        401: "wrong or missing credentials (--user / --password)",
        403: "request refused — check the client's IP allow-list for this machine",
        421: "host name refused — add it to the client's host whitelist or connect by IP",
    }
    return ClientError(f"{name}: HTTP {e.code}" + (f" — {hints[e.code]}" if e.code in hints else ""))


class Transmission:
    name = "transmission"
    default_port = 9091
    FIELDS = ["hashString", "name", "status", "rateDownload", "rateUpload", "percentDone",
              "peersConnected", "totalSize", "peers"]

    def __init__(self, url, user=None, password=None):
        self.url = normalize_url(url, self.default_port, "/transmission/rpc")
        self.session_id = ""
        self.auth = None
        if user:
            self.auth = "Basic " + base64.b64encode(f"{user}:{password or ''}".encode()).decode()

    def _call(self, method, arguments):
        body = json.dumps({"method": method, "arguments": arguments}).encode()
        for _ in range(2):
            headers = {"X-Transmission-Session-Id": self.session_id, "Content-Type": "application/json"}
            if self.auth:
                headers["Authorization"] = self.auth
            req = urllib.request.Request(self.url, data=body, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                    payload = json.load(resp)
            except urllib.error.HTTPError as e:
                if e.code == 409:  # CSRF handshake: retry with the session id it handed us
                    self.session_id = e.headers.get("X-Transmission-Session-Id", "")
                    continue
                raise _http_hint(self.name, e) from None
            if payload.get("result") != "success":
                raise ClientError(f"transmission: {payload.get('result')}")
            return payload["arguments"]
        raise ClientError("transmission: could not negotiate a session id")

    def snapshot(self):
        out = []
        for t in self._call("torrent-get", {"fields": self.FIELDS})["torrents"]:
            # status: 0 stopped, 1-2 checking, 3 queued, 4 downloading, 5 queued-seed, 6 seeding
            state = "paused" if t["status"] == 0 else "downloading" if t["percentDone"] < 1 else "seeding"
            out.append({
                "id": t["hashString"], "name": t["name"], "state": state,
                "down": t["rateDownload"], "up": t["rateUpload"], "progress": t["percentDone"],
                "connected": t["peersConnected"], "size": t["totalSize"],
                "peers": [{
                    "ip": p["address"], "client": p.get("clientName", ""),
                    "down": p.get("rateToClient", 0), "up": p.get("rateToPeer", 0),
                    "progress": p.get("progress", 0),
                } for p in t.get("peers", ())],
            })
        return out

    def external_ip(self):
        return None  # the RPC does not expose it


class _CookieClient:
    def __init__(self, url):
        self.base = self.url = normalize_url(url, self.default_port)
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def _open(self, path, data=None, headers=None):
        # Referer/Origin must match the client's own address or its CSRF check rejects us
        req = urllib.request.Request(self.base + path, data=data,
                                     headers={"Referer": self.base, "Origin": self.base, **(headers or {})})
        with self.opener.open(req, timeout=TIMEOUT) as resp:
            return resp.read()


class QBittorrent(_CookieClient):
    name = "qbittorrent"
    default_port = 8080

    def __init__(self, url, user=None, password=None):
        super().__init__(url)
        self.user, self.password = user, password

    def _login(self):
        if not self.user:
            raise ClientError("qbittorrent: login required — pass --user / --password, "
                              "or enable authentication bypass for this machine in the Web UI settings")
        form = urllib.parse.urlencode({"username": self.user, "password": self.password or ""}).encode()
        try:
            body = self._open("/api/v2/auth/login", data=form)
        except urllib.error.HTTPError as e:
            raise ClientError(f"qbittorrent: login refused (HTTP {e.code}) — "
                              "wrong credentials, or this IP is banned after failed attempts") from None
        if body.strip() == b"Fails.":
            raise ClientError("qbittorrent: wrong username or password")

    def _get(self, path, **params):
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        try:
            return json.loads(self._open(path + query))
        except urllib.error.HTTPError as e:
            if e.code != 403:
                raise _http_hint(self.name, e) from None
        self._login()  # session missing or expired
        try:
            return json.loads(self._open(path + query))
        except urllib.error.HTTPError as e:
            raise _http_hint(self.name, e) from None

    def snapshot(self):
        torrents = self._get("/api/v2/torrents/info")
        busy = [t for t in torrents
                if t.get("num_seeds", 0) + t.get("num_leechs", 0) > 0 or t.get("dlspeed") or t.get("upspeed")]

        def peers_of(t):
            reply = self._get("/api/v2/sync/torrentPeers", hash=t["hash"], rid=0)
            return t["hash"], list((reply.get("peers") or {}).values())

        peers = {}
        if busy:  # one request per torrent with connections, a few at a time
            with ThreadPoolExecutor(max_workers=min(8, len(busy))) as pool:
                peers = dict(pool.map(peers_of, busy))

        out = []
        for t in torrents:
            state = t.get("state", "")
            out.append({
                "id": t["hash"], "name": t.get("name", ""),
                "state": ("paused" if state.startswith(("paused", "stopped"))
                          else "downloading" if t.get("progress", 0) < 1 else "seeding"),
                "down": t.get("dlspeed", 0), "up": t.get("upspeed", 0), "progress": t.get("progress", 0),
                "connected": t.get("num_seeds", 0) + t.get("num_leechs", 0), "size": t.get("size", 0),
                "peers": [{
                    "ip": p.get("ip", ""), "client": p.get("client", ""),
                    "down": p.get("dl_speed", 0), "up": p.get("up_speed", 0), "progress": p.get("progress", 0),
                } for p in peers.get(t["hash"], ())],
            })
        return out

    def external_ip(self):
        info = self._get("/api/v2/transfer/info")  # qBittorrent 5.1+ reports the address peers see
        return info.get("last_external_address_v4") or info.get("last_external_address_v6") or None


class Deluge(_CookieClient):
    """Talks to deluge-web (the JSON-RPC endpoint behind the Web UI), not to deluged directly."""

    name = "deluge"
    default_port = 8112
    KEYS = ["name", "state", "download_payload_rate", "upload_payload_rate", "progress",
            "num_peers", "num_seeds", "total_size", "peers"]

    def __init__(self, url, user=None, password=None):
        super().__init__(url)
        self.password = password or "deluge"  # Deluge's stock Web UI password
        self.request_id = 0

    def _rpc_once(self, method, params):
        self.request_id += 1
        body = json.dumps({"method": method, "params": params, "id": self.request_id}).encode()
        try:
            return json.loads(self._open("/json", data=body, headers={"Content-Type": "application/json"}))
        except urllib.error.HTTPError as e:
            raise _http_hint(self.name, e) from None

    def _rpc(self, method, params=()):
        reply = self._rpc_once(method, list(params))
        if reply.get("error") and reply["error"].get("code") == 1:  # not authenticated
            self._login()
            reply = self._rpc_once(method, list(params))
        if reply.get("error"):
            raise ClientError(f"deluge: {reply['error'].get('message', reply['error'])}")
        return reply.get("result")

    def _login(self):
        if not self._rpc_once("auth.login", [self.password]).get("result"):
            raise ClientError("deluge: wrong Web UI password (--password)")
        if not self._rpc_once("web.connected", []).get("result"):
            hosts = self._rpc_once("web.get_hosts", []).get("result") or []
            if not hosts:
                raise ClientError("deluge: the Web UI has no daemon configured in its connection manager")
            self._rpc_once("web.connect", [hosts[0][0]])

    def snapshot(self):
        out = []
        for torrent_id, t in (self._rpc("core.get_torrents_status", [{}, self.KEYS]) or {}).items():
            progress = t.get("progress", 0) / 100
            out.append({
                "id": torrent_id, "name": t.get("name", ""),
                "state": ("paused" if t.get("state") == "Paused"
                          else "downloading" if progress < 1 else "seeding"),
                "down": t.get("download_payload_rate", 0), "up": t.get("upload_payload_rate", 0),
                "progress": progress, "connected": t.get("num_peers", 0) + t.get("num_seeds", 0),
                "size": t.get("total_size", 0),
                "peers": [{
                    # "1.2.3.4:6881" or "[2001:db8::1]:6881"
                    "ip": p.get("ip", "").rsplit(":", 1)[0].strip("[]"), "client": p.get("client", ""),
                    "down": p.get("down_speed", 0), "up": p.get("up_speed", 0), "progress": p.get("progress", 0),
                } for p in t.get("peers", ())],
            })
        return out

    def external_ip(self):
        return self._rpc("core.get_external_ip") or None


CLIENTS = {c.name: c for c in (Transmission, QBittorrent, Deluge)}
