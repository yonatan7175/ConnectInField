// Erasure code across frames: systematic Reed-Solomon over GF(256) with a
// Cauchy matrix. k data blocks + m repair blocks; ANY k of the k+m rebuild the data.
//
// Row ids: data block j has id j (0..k-1), repair block i has id k+i.
// Repair block i = sum_j C[i][j] * data_j, with C[i][j] = 1 / (x_i + y_j),
// x_i = k + i, y_j = j (+ is XOR in GF(256)). Every square submatrix of a Cauchy
// matrix is invertible, so any k received rows can be solved.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
const inv = (a) => {
  if (a === 0) throw new Error('GF(256): inverse of 0');
  return EXP[255 - LOG[a]];
};

/** Coefficients of the row with the given id, for a code with k data blocks. */
function rowCoeffs(id, k) {
  const r = new Uint8Array(k);
  if (id < k) r[id] = 1;
  else for (let j = 0; j < k; j++) r[j] = inv(id ^ j);
  return r;
}

/**
 * data: k equal-length Uint8Arrays. Returns m repair blocks: rows start..start+m-1
 * (default k..k+m-1). Any k distinct rows rebuild the data, so new rows can be made
 * on request and are always useful, whatever the receiver already has.
 */
export function encodeRepair(data, m, start = data.length) {
  const k = data.length;
  if (start + m > 256) throw new Error('too many blocks for GF(256)');
  const len = data[0].length;
  const out = [];
  for (let i = 0; i < m; i++) {
    const c = rowCoeffs(start + i, k);
    const blk = new Uint8Array(len);
    for (let j = 0; j < k; j++) {
      const cj = c[j];
      if (!cj) continue;
      const lc = LOG[cj];
      const d = data[j];
      for (let b = 0; b < len; b++) if (d[b]) blk[b] ^= EXP[lc + LOG[d[b]]];
    }
    out.push(blk);
  }
  return out;
}

/**
 * received: Map(rowId -> block). Needs at least k entries.
 * Returns the k data blocks.
 */
export function decodeErasure(received, k) {
  if (received.size < k) throw new Error(`need ${k} blocks, have ${received.size}`);
  // Prefer data rows (cheaper, exact), then fill with repair rows.
  const ids = [...received.keys()].sort((a, b) => a - b).slice(0, k);
  if (ids.every((id, i) => id === i)) return ids.map((id) => received.get(id));
  const len = received.get(ids[0]).length;
  // Augmented matrix [A | B], Gauss-Jordan elimination.
  const A = ids.map((id) => rowCoeffs(id, k));
  const B = ids.map((id) => Uint8Array.from(received.get(id)));
  for (let col = 0; col < k; col++) {
    let piv = col;
    while (piv < k && A[piv][col] === 0) piv++;
    if (piv === k) throw new Error('singular matrix');
    [A[col], A[piv]] = [A[piv], A[col]];
    [B[col], B[piv]] = [B[piv], B[col]];
    const pinv = inv(A[col][col]);
    for (let c = 0; c < k; c++) A[col][c] = mul(A[col][c], pinv);
    for (let b = 0; b < len; b++) B[col][b] = mul(B[col][b], pinv);
    for (let r = 0; r < k; r++) {
      const f = A[r][col];
      if (r === col || f === 0) continue;
      for (let c = 0; c < k; c++) A[r][c] ^= mul(f, A[col][c]);
      for (let b = 0; b < len; b++) B[r][b] ^= mul(f, B[col][b]);
    }
  }
  return B;
}
