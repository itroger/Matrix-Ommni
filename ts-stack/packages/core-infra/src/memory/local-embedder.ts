/**
 * Zero-dependency 1536-dimensional L2-normalized hybrid lexical/n-gram feature-hash embedder.
 *
 * - Supports both Chinese (character unigrams & bigrams) and Latin/code tokens (words & trigrams)
 * - Runs locally in <1ms with zero external API keys or network calls
 * - Directly compatible with PostgreSQL `pgvector` `vector(1536)` + HNSW `vector_cosine_ops`
 */
export const EMBEDDING_DIM = 1536;

function fnv1a32(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function extractFeatures(text: string): Array<{ token: string; weight: number }> {
  const normalized = text.toLowerCase().trim();
  if (!normalized) return [];

  const features: Array<{ token: string; weight: number }> = [];

  // 1. Word-level tokens (English, identifiers, numbers)
  const words = normalized.match(/[a-z0-9_.-]{2,}/g) ?? [];
  for (const w of words) {
    features.push({ token: `w:${w}`, weight: 2.0 });
    if (w.length >= 4 && w.length <= 24) {
      for (let i = 0; i <= w.length - 3; i++) {
        features.push({ token: `g3:${w.slice(i, i + 3)}`, weight: 0.6 });
      }
    }
  }

  // 2. CJK unigrams & bigrams (Chinese / Japanese / Korean)
  const cjkRuns = normalized.match(/[\u4e00-\u9fff\u3040-\u30ff]+/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i++) {
      features.push({ token: `c1:${run[i]}`, weight: 1.0 });
      if (i + 1 < run.length) {
        features.push({ token: `c2:${run.slice(i, i + 2)}`, weight: 2.2 });
      }
    }
  }

  return features;
}

export function computeLocalEmbedding(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIM);
  const features = extractFeatures(text);

  for (const { token, weight } of features) {
    const h1 = fnv1a32(token, 2166136261);
    const h2 = fnv1a32(token, 0x9e3779b1);
    const idx = h1 % EMBEDDING_DIM;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * weight;
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }

  if (normSq === 0) {
    // Non-zero unit fallback vector so cosine distance is well-defined
    const out = new Array<number>(EMBEDDING_DIM).fill(0);
    out[0] = 1;
    return out;
  }

  const invNorm = 1 / Math.sqrt(normSq);
  const out = new Array<number>(EMBEDDING_DIM);
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    out[i] = Number(((vec[i] ?? 0) * invNorm).toFixed(6));
  }
  return out;
}
