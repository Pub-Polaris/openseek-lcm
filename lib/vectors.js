/**
 * Vector storage for the summary tree.
 *
 * Deliberately small: this module only turns float vectors into rows and compares
 * rows back. It knows nothing about the embedding service, the schema or sessions,
 * so the arithmetic can be tested without a model or a database.
 *
 * Why int8 and not float32: the summary tree is 14.8k nodes, which is 43 MB as
 * float32 and 11 MB as int8. The archive was just moved off the system SSD, and a
 * retrieval aid does not deserve 30 MB of it. Each vector keeps one scale factor so
 * the quantisation error stays around 0.4% of the vector's range.
 *
 * @module vectors
 */

/** Bytes per stored vector: one int8 per dimension plus a float32 scale. */
export const VECTOR_HEADER_BYTES = 4;

/**
 * Quantise a float vector into int8 plus a scale.
 *
 * The scale is the largest absolute component, so the strongest direction of every
 * vector lands on ±127 and the error stays proportional rather than absolute.
 *
 * @param {ArrayLike<number>} values
 * @returns {{ dim: number, scale: number, data: Buffer }}
 */
export function packVector(values) {
  const dim = values.length;
  let scale = 0;
  for (let index = 0; index < dim; index += 1) {
    const magnitude = Math.abs(values[index]);
    if (magnitude > scale) scale = magnitude;
  }
  const data = Buffer.allocUnsafe(dim);
  if (scale === 0) {
    // A zero vector carries no direction; storing zeros keeps cosine at 0 later
    // instead of dividing by a zero scale.
    data.fill(0);
    return { dim, scale: 0, data };
  }
  const factor = 127 / scale;
  for (let index = 0; index < dim; index += 1) {
    const quantised = Math.round(values[index] * factor);
    data[index] = quantised < -127 ? -127 : quantised > 127 ? 127 : quantised;
  }
  return { dim, scale, data };
}

/**
 * Rebuild a float vector from its stored form.
 *
 * @param {{ dim: number, scale: number, data: Buffer|Uint8Array }} stored
 * @returns {Float32Array}
 */
export function unpackVector(stored) {
  const out = new Float32Array(stored.dim);
  if (!stored.scale) return out;
  const factor = stored.scale / 127;
  for (let index = 0; index < stored.dim; index += 1) {
    const raw = stored.data[index];
    out[index] = (raw > 127 ? raw - 256 : raw) * factor;
  }
  return out;
}

/**
 * Cosine similarity in [-1, 1], 0 when either side has no direction.
 *
 * @param {ArrayLike<number>} left
 * @param {ArrayLike<number>} right
 * @returns {number}
 */
export function cosine(left, right) {
  const dim = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < dim; index += 1) {
    const a = left[index];
    const b = right[index];
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

/**
 * Cosine against a stored int8 vector without unpacking it first.
 *
 * @param {ArrayLike<number>} query float vector
 * @param {{ dim: number, scale: number, data: Buffer|Uint8Array }} stored
 * @returns {number}
 */
export function cosineStored(query, stored) {
  if (!stored?.scale || stored.dim !== query.length) return 0;
  const factor = stored.scale / 127;
  let dot = 0;
  let queryNorm = 0;
  let storedNorm = 0;
  for (let index = 0; index < stored.dim; index += 1) {
    const raw = stored.data[index];
    const value = (raw > 127 ? raw - 256 : raw) * factor;
    dot += query[index] * value;
    queryNorm += query[index] * query[index];
    storedNorm += value * value;
  }
  if (queryNorm === 0 || storedNorm === 0) return 0;
  return dot / Math.sqrt(queryNorm * storedNorm);
}

/**
 * A short stable id for a vector set: model identity when the provider echoes the
 * name back, so the caller has to fold in the actual numbers.
 *
 * Two sets are compatible only when they produced the same fingerprint from the same
 * canary text; `model` alone is not evidence (the local Unsloth endpoint echoes
 * whatever name the request carried).
 *
 * @param {{ model?: string, dim: number, canaryVector?: ArrayLike<number> }} input
 * @returns {string}
 */
export function fingerprintOf(input) {
  // `model` is deliberately NOT part of the identity: the local endpoint echoes
  // whichever name the request carried, so two different names can be the same
  // weights and the same weights can arrive under a new name. Only what the model
  // actually produced counts.
  const parts = [String(input.dim)];
  if (input.canaryVector && input.canaryVector.length > 0) {
    let acc = 0;
    for (let index = 0; index < input.canaryVector.length; index += 1) {
      // Quantised to 6 decimals so float noise cannot change the identity.
      acc = (acc * 31 + Math.round(input.canaryVector[index] * 1e6)) % 2147483647;
    }
    parts.push(String(acc));
  } else {
    // Without a canary there is no evidence at all, so say so instead of hashing
    // the name into a value that looks authoritative.
    parts.push('no-canary');
  }
  let hash = 0;
  const text = parts.join('|');
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) % 2147483647;
  }
  return `v1:${hash.toString(16)}`;
}
