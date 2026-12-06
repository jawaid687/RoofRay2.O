import json
import struct

import numpy as np
import pytest

from roofray.export.binary import decode, encode


def test_roundtrip_and_alignment():
    blocks = {
        "a": np.arange(5, dtype=np.uint8),  # 5 bytes → padded to 8
        "b": np.arange(6, dtype=np.int16).reshape(3, 2),
        "c": np.linspace(0, 1, 7, dtype=np.float32),
        "d": np.array([[1, 2**32 - 1]], dtype=np.uint32),
        "e": np.array([np.pi]),
    }
    data = encode("chunk", {"id": "x", "n": 3, "ü": "ok"}, blocks)
    (hlen,) = struct.unpack_from("<I", data)
    assert hlen % 4 == 0
    header, out = decode(data)
    assert header["kind"] == "chunk" and header["meta"]["ü"] == "ok"
    for spec in header["blocks"]:
        assert spec["offset"] % 4 == 0
    for k, v in blocks.items():
        assert out[k].dtype == v.dtype and out[k].shape == v.shape
        np.testing.assert_array_equal(out[k], v)
    # header is valid JSON when trailing pad spaces are included
    json.loads(data[4:4 + hlen])


def test_big_endian_input_is_written_little_endian():
    a = np.arange(4, dtype=">u4")
    _, out = decode(encode("sun", {}, {"a": a}))
    np.testing.assert_array_equal(out["a"], [0, 1, 2, 3])


def test_rejects_bad_dtype_and_format():
    with pytest.raises(TypeError):
        encode("sun", {}, {"x": np.zeros(2, np.int64)})
    with pytest.raises(ValueError):
        decode(struct.pack("<I", 4) + b'{}  ')
