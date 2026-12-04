// Which Artifacts binding serves a namespace. The Worker's own namespace (WEFT_ARTIFACTS_NAMESPACE, default `weft`) is
// ARTIFACTS; Irios Cloud projects (WEFT_IRIOS_NAMESPACE, default `irios`) are IRIOS_ARTIFACTS. A repo's namespace is
// artifacts_repos.namespace (D1); its forks live in the same namespace.

import type { ArtifactsLike } from "@weft/artifacts";

export interface NamespacedArtifacts {
  ARTIFACTS: ArtifactsLike;
  IRIOS_ARTIFACTS?: ArtifactsLike;
  WEFT_ARTIFACTS_NAMESPACE?: string;
  WEFT_IRIOS_NAMESPACE?: string;
}

/**
 * The binding serving `namespace`: IRIOS_ARTIFACTS for the Irios namespace, ARTIFACTS for anything else (absent, the
 * Worker's own, or a row written before namespaces were routed). An Irios repo on a Worker without IRIOS_ARTIFACTS
 * throws rather than minting tokens in the wrong namespace.
 */
export function artifactsFor(env: NamespacedArtifacts, namespace?: string | null): ArtifactsLike {
  const irios = env.WEFT_IRIOS_NAMESPACE ?? "irios";
  if (namespace !== irios || namespace === (env.WEFT_ARTIFACTS_NAMESPACE ?? "weft")) return env.ARTIFACTS;
  if (env.IRIOS_ARTIFACTS) return env.IRIOS_ARTIFACTS;
  throw new Error(`no Artifacts binding for namespace ${namespace} (IRIOS_ARTIFACTS is not configured)`);
}
