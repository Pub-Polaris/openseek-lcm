/**
 * The optional semantic retrieval bridge.
 *
 * Optional in every direction: the service may be absent, disabled, or down, and
 * the lexical paths must not notice. That is why this is a factory rather than an
 * inject: a declared `inject` would make the whole plugin inactive when the
 * service is missing, which is the opposite of optional.
 *
 * The vector backfill lives here too -- it is the only writer of node_vectors, and
 * it must never block apply() or break retrieval.
 *
 * @module lifecycle/semantic
 */

import { fingerprintOf, packVector } from '../vectors.js';

/**
 * @param {{ctx: object, config: object, store: object, logger: object}} input
 * @returns {{semantic: {available: Function, fingerprint: Function, embedQuery: Function}, enabled: boolean}}
 */
export function createSemanticBridge({ ctx, config, store, logger }) {
  const resolved = config;
  // Semantic retrieval bridge. Optional in every direction: the service may be
  // absent, disabled, or down, and the lexical paths must not notice.
  const embeddingsService =
    typeof ctx.get === 'function' ? ctx.get(resolved.embeddings.service) : undefined;
  const embeddingsUsable =
    resolved.embeddings.enabled &&
    embeddingsService !== undefined &&
    typeof embeddingsService?.embed === 'function' &&
    (typeof embeddingsService.available === 'function' ? embeddingsService.available() === true : true);

  let fingerprintPromise;
  let lastFingerprint = 'unknown';
  /** Identity of the current embedding set, derived from a canary vector. */
  function semanticFingerprint() {
    if (!fingerprintPromise) {
      fingerprintPromise = (async () => {
        const canary = embeddingsService.embedOne
          ? await embeddingsService.embedOne('lcm fingerprint canary')
          : (await embeddingsService.embed(['lcm fingerprint canary']))[0];
        return fingerprintOf({ dim: canary.length, canaryVector: canary });
      })().catch(() => 'unknown');
    }
    return fingerprintPromise;
  }

  const semantic = {
    available: () => embeddingsUsable,
    // The tool calls this at query time; by then the backfill has resolved it.
    fingerprint: () => lastFingerprint,
    embedQuery: async (text) => {
      const [vector] = await embeddingsService.embed([String(text).slice(0, 1200)]);
      return vector;
    },
  };

  // Backfill vectors for the summary tree in the background. It must never block
  // apply() and must never break retrieval: every failure returns quietly, because
  // semantic search is an aid and the lexical paths keep working without it.
  if (embeddingsUsable && !storeError) {
    ctx.effect(() => {
      let cancelled = false;
      (async () => {
        const fingerprint = await semanticFingerprint();
        if (fingerprint === 'unknown' || cancelled) return;
        lastFingerprint = fingerprint;
        logger.info?.(`[lcm] semantic set ${fingerprint}`);
        for (;;) {
          if (cancelled) return;
          let batch;
          try {
            batch = store.summaryNodesNeedingVectors(fingerprint, resolved.embeddings.batchSize);
          } catch {
            return;
          }
          if (!Array.isArray(batch) || batch.length === 0) return;
          let vectors;
          try {
            vectors = await embeddingsService.embed(batch.map((node) => String(node.text ?? '').slice(0, 1200)));
          } catch {
            return;
          }
          try {
            store.upsertNodeVectors(
              batch.map((node, index) => ({
                nodeId: node.nodeId,
                sessionId: node.sessionId,
                ...packVector(vectors[index] ?? []),
              })),
              fingerprint,
            );
          } catch {
            return;
          }
        }
      })().catch(() => {});
      return () => {
        cancelled = true;
      };
    }, 'lcm semantic backfill');
  }


  return { semantic, enabled: embeddingsUsable };
}
