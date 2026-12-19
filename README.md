# tmapperr

A live map of the peers your torrent client is connected to. tmapperr polls the
client, looks every peer up in a local GeoIP database, and draws the traffic on a
globe: which cities you are downloading from, which you are uploading to, and how
fast.

It works with Transmission, qBittorrent and Deluge, and needs nothing but
Python 3.8+ — no packages to install, no build step.

![tmapperr showing download arcs from a dozen cities converging on one point](tmapperr.png)

## What you see

- **Arcs** between you and each city. Cyan is download, amber is upload. The
  dashes travel in the direction the data moves, and get thicker and faster with
  the transfer rate. Thin grey lines are peers that are connected but idle.
- **City markers**, sized by the number of peers there. Hover one for its peers.
- **Left panel**: current rates, a five-minute history, and the torrents that have
  peers. Click a torrent to show only its peers on the map.
- **Right panel**: cities, busiest first. Click one to zoom in on it and list
  every peer there together with the torrent it is on.

## Quick start

From a checkout of this repository:

```sh
python3 tmapperr.py --fetch-geoip   # once: downloads the GeoIP database, about 125 MB
python3 tmapperr.py                 # Transmission on this machine
```

Then open <http://localhost:8787/>.

## Connecting to a client

`--client` picks the client, `--url` says where its API listens. `--url` takes a
host, `host:port`, or a full URL; whatever is missing is filled in with the
client's defaults.

```sh
python3 tmapperr.py --client transmission --url nas.lan:9091
python3 tmapperr.py --client qbittorrent  --url 192.168.1.10:8080 --user admin
python3 tmapperr.py --client deluge       --url https://seedbox.example.com/deluge
```

| Client | Default address | What it needs |
| --- | --- | --- |
| `transmission` | `127.0.0.1:9091` | RPC enabled. From another machine: that machine's IP in `rpc-whitelist`; if you connect by host name rather than IP, the name in `rpc-host-whitelist`. |
| `qbittorrent` | `127.0.0.1:8080` | Web UI enabled, plus `--user`/`--password` or "Bypass authentication for clients in whitelisted IP subnets". |
| `deluge` | `127.0.0.1:8112` | `deluge-web` running (tmapperr talks to the Web UI, not to `deluged`), and its password in `--password` (the stock one is `deluge`). |

Tested against Transmission 3.00. The qBittorrent and Deluge backends follow
those clients' APIs but have so far only been run against mock servers, so
reports from real setups are welcome.

## Options

Every option has an environment variable, which is the better place for the
password.

| Option | Variable | Default | |
| --- | --- | --- | --- |
| `--client` | `TMAPPERR_CLIENT` | `transmission` | `transmission`, `qbittorrent` or `deluge` |
| `--url` | `TMAPPERR_URL` | localhost, client's port | where the client's API listens |
| `--user` | `TMAPPERR_USER` | | client username |
| `--password` | `TMAPPERR_PASSWORD` | | client password |
| `--listen` | `TMAPPERR_LISTEN` | `0.0.0.0:8787` | address to serve the map on |
| `--home` | `TMAPPERR_HOME` | auto | your point on the map: an IP address, or `lat,lon[,label]` |
| `--geoip` | `TMAPPERR_GEOIP` | `data/dbip-city-lite.mmdb` | any city-level MMDB file |
| `--allow-all` | `TMAPPERR_ALLOW_ALL=1` | off | answer browsers outside private networks |
| `--fetch-geoip` | | | download the database to the `--geoip` path and exit |

## Where "me" is

Every arc starts or ends at the torrent client's own location. tmapperr takes
it from the first of these that is available:

1. `--home`;
2. the external address the client reports about itself (qBittorrent 5.1+, Deluge);
3. the public address of the machine tmapperr runs on.

Transmission does not report its address, so set `--home` when tmapperr runs on
a different network than the Transmission host, or when the client goes out
through a VPN.

## Privacy and exposure

- Peer addresses are looked up in the local database and are not sent anywhere.
- Outbound requests: the torrent client; a what-is-my-IP service
  (`api.ipify.org`, falling back to `icanhazip.com` and `ifconfig.me`) every
  30 minutes, only when step 3 above is used; and `db-ip.com` when you run
  `--fetch-geoip`.
- The page loads nothing from the internet. The globe library, textures and
  country outlines are served from `static/`.
- There is no authentication and no TLS. By default the server only answers
  loopback and private-range addresses. The page shows peer addresses and
  torrent names, so if you publish it, put it behind a reverse proxy that
  authenticates — and note that behind a proxy on the same host every request
  looks local.

## Running it as a service

`contrib/tmapperr.service` is a systemd user unit. Adjust the paths and options
in it, then:

```sh
cp contrib/tmapperr.service ~/.config/systemd/user/
systemctl --user enable --now tmapperr
```

## Accuracy

City-level GeoIP is approximate. A peer behind a VPN or in a datacenter shows up
where its provider is registered, and all peers in one city share one marker.

## Credits

- [globe.gl](https://github.com/vasturiano/globe.gl) (MIT), bundled in `static/vendor/`.
- Earth and sky textures from the [three-globe](https://github.com/vasturiano/three-globe) example assets (MIT).
- Country outlines from [Natural Earth](https://www.naturalearthdata.com/) (public domain).
- Geolocation data: [DB-IP City Lite](https://db-ip.com/db/download/ip-to-city-lite),
  CC BY 4.0. It is downloaded by `--fetch-geoip`, not distributed here, and the
  attribution link on the page is there because that licence requires it.

## License

MIT, see [LICENSE](LICENSE).
