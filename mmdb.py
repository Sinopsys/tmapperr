"""Minimal pure-Python reader for MaxMind DB (.mmdb) files. Stdlib only.

Implements just enough of the format (https://maxmind.github.io/MaxMind-DB/)
to look up an IPv4/IPv6 address and decode the record attached to it.
"""
import ipaddress
import mmap
import struct

_METADATA_MARKER = b"\xab\xcd\xefMaxMind.com"


class MMDB:
    def __init__(self, path):
        self._file = open(path, "rb")
        self._buf = mmap.mmap(self._file.fileno(), 0, access=mmap.ACCESS_READ)
        marker = self._buf.rfind(_METADATA_MARKER)
        if marker < 0:
            raise ValueError(f"{path}: not a MaxMind DB file")
        self._data_start = 0  # metadata pointers are relative to the metadata block
        meta, _ = self._decode(marker + len(_METADATA_MARKER), marker + len(_METADATA_MARKER))
        self.metadata = meta
        self._node_count = meta["node_count"]
        self._record_size = meta["record_size"]
        self._ip_version = meta["ip_version"]
        if self._record_size not in (24, 28, 32):
            raise ValueError(f"unsupported record size {self._record_size}")
        self._node_bytes = self._record_size // 4
        self._tree_size = self._node_count * self._node_bytes
        self._data_start = self._tree_size + 16
        # In an IPv6 tree, IPv4 addresses live under ::/96 — find that subtree once.
        self._ipv4_start = 0
        if self._ip_version == 6:
            node = 0
            for _ in range(96):
                if node >= self._node_count:
                    break
                node = self._read_record(node, 0)
            self._ipv4_start = node

    def close(self):
        self._buf.close()
        self._file.close()

    def lookup(self, address):
        """Return the decoded record for an IP address string, or None."""
        ip = ipaddress.ip_address(address)
        if ip.version == 6 and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if ip.version == 4:
            bits, node = 32, self._ipv4_start
        else:
            if self._ip_version == 4:
                return None
            bits, node = 128, 0
        packed = int(ip)
        for i in range(bits - 1, -1, -1):
            if node >= self._node_count:
                break
            node = self._read_record(node, (packed >> i) & 1)
        if node <= self._node_count:  # == node_count: no data; < node_count: ran out of bits
            return None
        offset = node - self._node_count + self._tree_size
        value, _ = self._decode(offset, self._data_start)
        return value

    def _read_record(self, node, bit):
        buf, base = self._buf, node * self._node_bytes
        rs = self._record_size
        if rs == 24:
            o = base + 3 * bit
            return (buf[o] << 16) | (buf[o + 1] << 8) | buf[o + 2]
        if rs == 28:
            mid = buf[base + 3]
            if bit == 0:
                return ((mid & 0xF0) << 20) | (buf[base] << 16) | (buf[base + 1] << 8) | buf[base + 2]
            return ((mid & 0x0F) << 24) | (buf[base + 4] << 16) | (buf[base + 5] << 8) | buf[base + 6]
        o = base + 4 * bit
        return struct.unpack_from(">I", buf, o)[0]

    def _decode(self, offset, pointer_base):
        """Decode one value at `offset`. Returns (value, offset_after_value)."""
        buf = self._buf
        ctrl = buf[offset]
        offset += 1
        type_ = ctrl >> 5
        if type_ == 1:  # pointer
            size_bits = (ctrl >> 3) & 0x3
            low = ctrl & 0x7
            if size_bits == 0:
                ptr = (low << 8) | buf[offset]
            elif size_bits == 1:
                ptr = 2048 + ((low << 16) | (buf[offset] << 8) | buf[offset + 1])
            elif size_bits == 2:
                ptr = 526336 + ((low << 24) | (buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2])
            else:
                ptr = struct.unpack_from(">I", buf, offset)[0]
            offset += size_bits + 1
            value, _ = self._decode(pointer_base + ptr, pointer_base)
            return value, offset
        if type_ == 0:  # extended type
            type_ = 7 + buf[offset]
            offset += 1
        size = ctrl & 0x1F
        if size == 29:
            size = 29 + buf[offset]
            offset += 1
        elif size == 30:
            size = 285 + ((buf[offset] << 8) | buf[offset + 1])
            offset += 2
        elif size == 31:
            size = 65821 + ((buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2])
            offset += 3

        if type_ == 2:  # UTF-8 string
            return buf[offset:offset + size].decode("utf-8", "replace"), offset + size
        if type_ == 3:  # double
            return struct.unpack_from(">d", buf, offset)[0], offset + 8
        if type_ == 4:  # bytes
            return bytes(buf[offset:offset + size]), offset + size
        if type_ in (5, 6, 9, 10):  # unsigned ints
            return int.from_bytes(buf[offset:offset + size], "big"), offset + size
        if type_ == 7:  # map
            result = {}
            for _ in range(size):
                key, offset = self._decode(offset, pointer_base)
                result[key], offset = self._decode(offset, pointer_base)
            return result, offset
        if type_ == 8:  # int32
            return int.from_bytes(buf[offset:offset + size], "big", signed=True), offset + size
        if type_ == 11:  # array
            result = []
            for _ in range(size):
                item, offset = self._decode(offset, pointer_base)
                result.append(item)
            return result, offset
        if type_ == 14:  # boolean
            return bool(size), offset
        if type_ == 15:  # float
            return struct.unpack_from(">f", buf, offset)[0], offset + 4
        raise ValueError(f"unsupported MMDB data type {type_}")
