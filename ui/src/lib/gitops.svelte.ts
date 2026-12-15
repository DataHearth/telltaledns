// REQ: OPS-005 (ADR-048, ADR-069, ADR-280) — shared GitOps state for all UI config editors.
// Distinguishes:
// - `locked`: cluster config_authority === "gitops" (backend rejects all config writes with 409 gitops_managed).
// - `nodeManaged`: node config_source === "gitops" without cluster gitops authority (writes override the Git
//   file locally in state.db and return keepInGit TOML; warn proactively so UI edits do not silently drift from Argo CD / Flux).
import { api, type S } from './api';

let infoSource = $state<string | null>(null);
let clusterAuthority = $state<string | null>(null);
let clusterNodeSource = $state<string | null>(null);
let inflight: Promise<void> | null = null;

export const gitops = {
  get locked(): boolean {
    return clusterAuthority === 'gitops';
  },
  get nodeManaged(): boolean {
    return !this.locked && (infoSource === 'gitops' || clusterNodeSource === 'gitops');
  },
};

export function syncGitopsFromInfo(info: S['SystemInfo'] | null | undefined): void {
  const src = (info as (S['SystemInfo'] & { configSource?: string | null }) | null | undefined)?.configSource;
  if (typeof src === 'string') infoSource = src;
}

export function syncGitopsFromCluster(c: S['ClusterView'] | null | undefined): void {
  if (!c) return;
  clusterAuthority = c.authority ?? null;
  const self = c.nodes.find((n) => n.thisNode);
  if (self?.configSource) clusterNodeSource = self.configSource;
}

/** Reads `/api/v1/cluster` (deduplicated while in flight) to refresh GitOps authority and node configSource. */
export function refreshGitops(): Promise<void> {
  if (inflight) return inflight;
  inflight = api
    .cluster()
    .then((c) => syncGitopsFromCluster(c))
    .catch(() => {
      // Best-effort: the backend still enforces 409 gitops_managed authoritatively on every write.
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
