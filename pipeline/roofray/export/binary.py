"""`roofray-bin` container writer/reader (shared/schemas/binary_container.md).

[u32 header_len][header JSON, space-padded to 4][block 0][pad 4][block 1]...
Offsets are relative to the start of the block section. Little-endian, C-order.
"""

from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

FORMAT = "roofray-bin"
VERSION = 1
DTYPES = {"uint8", "int16", "uint16", "int32", "uint32", "float32", "float64"}


def _pad4(n: int) -> int:
    return (-n) % 4


def encode(kind: str, meta: dict, blocks: dict[str, np.ndarray]) -> bytes:
    specs, bufs, off = [], [], 0
    for name, arr in blocks.items():
        a = np.ascontiguousarray(arr)
        if a.dtype.name not in DTYPES:
            raise TypeError(f"block {name}: dtype {a.dtype} not allowed")
        raw = a.astype(a.dtype.newbyteorder("<"), copy=False).tobytes()
        specs.append({"name": name, "dtype": a.dtype.name, "shape": list(a.shape), "offset": off, "nbytes": len(raw)})
        bufs.append(raw + b"\0" * _pad4(len(raw)))
        off += len(raw) + _pad4(len(raw))
    header = json.dumps({"format": FORMAT, "version": VERSION, "kind": kind, "meta": meta, "blocks": specs},
                        separators=(",", ":"), ensure_ascii=False).encode()
    header += b" " * _pad4(len(header))
    return struct.pack("<I", len(header)) + header + b"".join(bufs)


def write(path: Path, kind: str, meta: dict, blocks: dict[str, np.ndarray]) -> int:
    data = encode(kind, meta, blocks)
    path.write_bytes(data)
    return len(data)


def decode(data: bytes) -> tuple[dict, dict[str, np.ndarray]]:
    (hlen,) = struct.unpack_from("<I", data, 0)
    header = json.loads(data[4:4 + hlen].decode())
    if header.get("format") != FORMAT or header.get("version") != VERSION:
        raise ValueError(f"not a {FORMAT} v{VERSION} container")
    base = 4 + hlen
    out = {}
    for b in header["blocks"]:
        dt = np.dtype(b["dtype"]).newbyteorder("<")
        n = int(np.prod(b["shape"])) if b["shape"] else 1
        out[b["name"]] = np.frombuffer(data, dt, n, base + b["offset"]).reshape(b["shape"])
    return header, out


def read(path: Path) -> tuple[dict, dict[str, np.ndarray]]:
    return decode(Path(path).read_bytes())
