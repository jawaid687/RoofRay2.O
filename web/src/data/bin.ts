/**
 * `roofray-bin` container reader (shared/schemas/binary_container.md).
 * [u32 header_len][header JSON][blocks, 4-byte aligned]. Little-endian, C-order.
 */

export type DType =
  "uint8" | "int16" | "uint16" | "int32" | "uint32" | "float32" | "float64";
export type TypedArray =
  | Uint8Array
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

export interface BlockSpec {
  name: string;
  dtype: DType;
  shape: number[];
  offset: number;
  nbytes: number;
}

export interface Block {
  dtype: DType;
  shape: number[];
  data: TypedArray;
}

export interface Container<M = Record<string, unknown>> {
  kind: string;
  meta: M;
  blocks: Record<string, Block>;
}

const CTORS = {
  uint8: Uint8Array,
  int16: Int16Array,
  uint16: Uint16Array,
  int32: Int32Array,
  uint32: Uint32Array,
  float32: Float32Array,
  float64: Float64Array,
} as const;

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function decode<M = Record<string, unknown>>(
  buf: ArrayBuffer
): Container<M> {
  if (!LITTLE_ENDIAN) throw new Error("big-endian hosts are not supported");
  const dv = new DataView(buf);
  const hlen = dv.getUint32(0, true);
  const header = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buf, 4, hlen))
  );
  if (header.format !== "roofray-bin" || header.version !== 1)
    throw new Error("not a roofray-bin v1 container");
  const base = 4 + hlen;
  const blocks: Record<string, Block> = {};
  for (const b of header.blocks as BlockSpec[]) {
    const Ctor = CTORS[b.dtype];
    if (!Ctor) throw new Error(`block ${b.name}: dtype ${b.dtype} not allowed`);
    const n = b.shape.reduce((a, c) => a * c, 1);
    const start = base + b.offset;
    // blocks are 4-byte aligned only: float64 views need 8, so copy when misaligned
    const data =
      start % Ctor.BYTES_PER_ELEMENT === 0
        ? new Ctor(buf, start, n)
        : new Ctor(buf.slice(start, start + n * Ctor.BYTES_PER_ELEMENT));
    blocks[b.name] = { dtype: b.dtype, shape: b.shape, data };
  }
  return { kind: header.kind, meta: header.meta as M, blocks };
}
