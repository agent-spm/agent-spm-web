import type { SupabaseClient } from "@supabase/supabase-js";
import { buildCuratedPackageBundle } from "@/lib/packaging/deterministic-tgz";
import type { SkillScanFinding } from "@/lib/security/skill-scanner";
import { isMissingColumnError } from "@/lib/supabase/postgrest-errors";
import {
  inspectUpstreamRepository,
  parseGithubRepoInput,
  resolveNextVersion,
  type DiscoveredUpstreamSkill,
  type UpstreamInspectionResult,
} from "@/lib/curated/upstream-github";

export const SYSTEM_INDEXER_OWNER_ID = "system:agent-spm-indexer";
export const CURATED_BOT_PUBLISHER = "agent-spm[bot]";

export type CuratedModeInput = "auto" | "mirrored" | "indexed";
export type ResolvedCuratedSourceType = "mirrored" | "indexed";

export interface ExistingCuratedPackageRow {
  id: string;
  name: string;
  latest_version: string | null;
  source_type?: string | null;
  claim_status?: string | null;
  upstream_repo?: string | null;
  upstream_branch?: string | null;
  upstream_path?: string | null;
  upstream_tree_sha?: string | null;
  upstream_etag?: string | null;
  status?: string | null;
  last_synced_at?: string | null;
}

export interface PublishCuratedOutcome {
  outcome:
    | "published"
    | "synced"
    | "unchanged"
    | "skipped_claimed"
    | "skipped_collision"
    | "blocked_security"
    | "failed";
  scopedName: string;
  version?: string;
  upstreamPath: string;
  sourceType?: ResolvedCuratedSourceType;
  integrity?: string;
  releaseUrl?: string;
  warning?: string;
  reason?: string;
  error?: string;
  findings?: SkillScanFinding[];
}

export interface CuratedMirrorEdgeResult {
  success: boolean;
  repoFullName?: string;
  releaseTag?: string;
  assetDownloadUrl?: string;
  grantedCollaborator?: string;
  permission?: string;
  error?: string;
}

/**
 * Resolves the effective hybrid storage mode while enforcing legal safety:
 * non-permissive or unknown-license repositories are never mirrored to GITHUB_ORG.
 */
export function resolveHybridSourceType(
  requestedMode: CuratedModeInput,
  licensePermissive: boolean
): {
  sourceType: ResolvedCuratedSourceType;
  downgradedReason: string | null;
} {
  if (requestedMode === "indexed") {
    return { sourceType: "indexed", downgradedReason: null };
  }

  if (licensePermissive) {
    return { sourceType: "mirrored", downgradedReason: null };
  }

  return {
    sourceType: "indexed",
    downgradedReason:
      requestedMode === "mirrored"
        ? "Mirror requested, but upstream license is non-permissive or unrecognized; safely indexed instead."
        : "Upstream license is non-permissive or unrecognized; indexed with upstream attribution only.",
  };
}

/**
 * Produces a valid, collision-free repository name inside GITHUB_ORG for mirrored skills.
 */
export function buildCuratedMirrorRepoName(authorHandle: string, leafName: string): string {
  const cleanAuthor = authorHandle.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const cleanLeaf = leafName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const combined = `skill-${cleanAuthor || "upstream"}-${cleanLeaf || "skill"}`;
  return combined.slice(0, 100).replace(/[^a-z0-9]$/, "0");
}

export function resolvePublicSiteBaseUrl(): string {
  const configured =
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "");
  return (configured || "https://agent-spm.com").replace(/\/+$/, "");
}

/**
 * Calls the internal Supabase `curated-mirror` Edge Function signed with CURATED_MIRROR_SECRET,
 * SUPABASE_SERVICE_KEY, or SUPABASE_SERVICE_ROLE_KEY so GitHub App keys stay strictly inside Edge Functions.
 */
export async function invokeCuratedMirrorEdgeFunction(payload: {
  action?: "mirror" | "grant_claim_access";
  repoName: string;
  packageName?: string;
  version?: string;
  description?: string;
  upstreamUrl?: string;
  files?: Record<string, string>;
  tarballBase64?: string;
  assetName?: string;
  commitMessage?: string;
  targetUsername?: string;
}): Promise<{ ok: true; data: CuratedMirrorEdgeResult } | { ok: false; error: string }> {
  const supabaseUrl = (
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_URL ||
    ""
  ).replace(/\/+$/, "");
  const serviceKey =
    process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const mirrorSecret = process.env.CURATED_MIRROR_SECRET;
  const authToken = serviceKey || mirrorSecret;

  if (!supabaseUrl || !authToken) {
    return {
      ok: false,
      error: "Supabase URL or service role key is not configured on the server.",
    };
  }

  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/curated-mirror`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
        ...(mirrorSecret ? { "x-curated-secret": mirrorSecret } : {}),
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(45000),
    });

    const data = (await res.json().catch(() => ({}))) as CuratedMirrorEdgeResult & {
      error?: string;
    };

    if (!res.ok || !data?.success) {
      return {
        ok: false,
        error: data?.error || `curated-mirror returned HTTP ${res.status}`,
      };
    }

    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error invoking curated-mirror",
    };
  }
}

async function lookupExistingCuratedPackage(
  adminSupabase: SupabaseClient,
  upstreamRepo: string,
  upstreamPath: string,
  scopedName: string
): Promise<{
  existingByUpstream: ExistingCuratedPackageRow | null;
  collisionByName: ExistingCuratedPackageRow | null;
  migrationMissing?: string;
}> {
  let upstreamQuery = adminSupabase
    .from("packages")
    .select(
      "id, name, latest_version, source_type, claim_status, upstream_repo, upstream_branch, upstream_path, upstream_tree_sha, upstream_etag, status"
    )
    .ilike("upstream_repo", upstreamRepo);

  upstreamQuery = upstreamPath
    ? upstreamQuery.eq("upstream_path", upstreamPath)
    : upstreamQuery.or("upstream_path.eq.,upstream_path.is.null");

  const { data: upstreamMatch, error: upErr } = await upstreamQuery.maybeSingle();

  if (upErr && isMissingColumnError(upErr)) {
    return {
      existingByUpstream: null,
      collisionByName: null,
      migrationMissing:
        "Missing curated registry columns on public.packages. Run supabase/migrations/20261202_curated_hybrid_registry.sql in Supabase SQL Editor.",
    };
  }

  if (upstreamMatch) {
    return {
      existingByUpstream: upstreamMatch as ExistingCuratedPackageRow,
      collisionByName: null,
    };
  }

  const { data: nameMatch } = await adminSupabase
    .from("packages")
    .select("id, name, latest_version, source_type, claim_status, status")
    .eq("name", scopedName)
    .maybeSingle();

  return {
    existingByUpstream: null,
    collisionByName: (nameMatch as ExistingCuratedPackageRow | null) || null,
  };
}

/**
 * Publishes or syncs a single curated skill using the hybrid (mirrored vs indexed) pipeline.
 */
export async function publishOrSyncCuratedSkill(params: {
  adminSupabase: SupabaseClient;
  inspection: UpstreamInspectionResult;
  skill: DiscoveredUpstreamSkill;
  requestedMode: CuratedModeInput;
  isSync?: boolean;
  actorId?: string | null;
  actorEmail?: string | null;
  existingByUpstream?: ExistingCuratedPackageRow | null;
}): Promise<PublishCuratedOutcome> {
  const { adminSupabase, inspection, skill, requestedMode, isSync = false } = params;

  if (!skill.scan.passed) {
    return {
      outcome: "blocked_security",
      scopedName: skill.scopedName,
      upstreamPath: skill.upstreamPath,
      reason: "Blocked by security scanner before publishing.",
      findings: skill.scan.findings,
    };
  }

  let existing = params.existingByUpstream ?? null;
  if (!existing) {
    const lookup = await lookupExistingCuratedPackage(
      adminSupabase,
      inspection.fullSlug,
      skill.upstreamPath,
      skill.scopedName
    );
    if (lookup.migrationMissing) {
      return {
        outcome: "failed",
        scopedName: skill.scopedName,
        upstreamPath: skill.upstreamPath,
        error: lookup.migrationMissing,
      };
    }

    existing = lookup.existingByUpstream;

    if (!existing && lookup.collisionByName) {
      const col = lookup.collisionByName;
      if (col.claim_status === "claimed" || col.source_type === "native" || !col.source_type) {
        return {
          outcome: "skipped_collision",
          scopedName: skill.scopedName,
          upstreamPath: skill.upstreamPath,
          reason: `Package name ${skill.scopedName} is already owned by a registered author.`,
        };
      }
      // Same curated namespace without exact upstream_path match: treat as claimed collision for safety.
      return {
        outcome: "skipped_collision",
        scopedName: skill.scopedName,
        upstreamPath: skill.upstreamPath,
        reason: `Package name ${skill.scopedName} is already indexed from another upstream path.`,
      };
    }
  }

  if (existing && (existing.claim_status === "claimed" || existing.source_type === "native")) {
    return {
      outcome: "skipped_claimed",
      scopedName: existing.name,
      upstreamPath: skill.upstreamPath,
      reason: "Package has been claimed by its upstream author; automated sync disabled.",
    };
  }

  const nowIso = new Date().toISOString();

  if (isSync && existing && existing.upstream_tree_sha && existing.upstream_tree_sha === skill.treeSha) {
    await adminSupabase
      .from("packages")
      .update({
        last_synced_at: nowIso,
        upstream_commit: inspection.commitSha || null,
        upstream_etag: inspection.etag || null,
      })
      .eq("id", existing.id);

    return {
      outcome: "unchanged",
      scopedName: existing.name,
      version: existing.latest_version || "1.0.0",
      upstreamPath: skill.upstreamPath,
    };
  }

  const scopedName = existing?.name || skill.scopedName;
  const leafName = scopedName.includes("/") ? scopedName.split("/")[1] : skill.skillName;
  const authorHandle = inspection.owner.toLowerCase();

  const targetVersion = existing
    ? existing.upstream_tree_sha === skill.treeSha && existing.latest_version
      ? existing.latest_version
      : resolveNextVersion(existing.latest_version || "1.0.0", skill.version)
    : skill.version;

  const { sourceType: plannedSourceType, downgradedReason } = resolveHybridSourceType(
    requestedMode,
    inspection.licensePermissiveForMirror
  );

  const bundle = buildCuratedPackageBundle({
    scopedName,
    leafName,
    version: targetVersion,
    description: skill.description,
    license: inspection.license,
    authorHandle,
    upstreamRepo: inspection.fullSlug,
    upstreamBranch: inspection.branch,
    upstreamPath: skill.upstreamPath,
    upstreamCommit: inspection.commitSha,
    skillMarkdown: skill.skillMarkdown,
    readmeMarkdown: skill.readmeMarkdown,
    licenseText: inspection.licenseText,
  });

  let effectiveSourceType: ResolvedCuratedSourceType = plannedSourceType;
  let warning: string | undefined = downgradedReason || undefined;
  let releaseUrl = `${resolvePublicSiteBaseUrl()}/api/packages/download?package=${encodeURIComponent(
    scopedName
  )}&version=${encodeURIComponent(targetVersion)}`;
  let githubRepoValue = inspection.fullSlug;

  if (plannedSourceType === "mirrored") {
    const mirrorRepoName = buildCuratedMirrorRepoName(authorHandle, leafName);
    const mirrorRes = await invokeCuratedMirrorEdgeFunction({
      action: "mirror",
      repoName: mirrorRepoName,
      packageName: scopedName,
      version: targetVersion,
      description: skill.description,
      upstreamUrl: bundle.upstreamUrl,
      files: bundle.files,
      tarballBase64: bundle.buffer.toString("base64"),
      assetName: `${leafName}-${targetVersion}.tgz`,
      commitMessage: `chore(mirror): sync ${scopedName}@${targetVersion} from ${inspection.fullSlug}`,
    });

    if (!mirrorRes.ok) {
      if (requestedMode === "auto") {
        effectiveSourceType = "indexed";
        warning = `Mirror unavailable (${mirrorRes.error}); safely indexed with upstream provenance.`;
      } else {
        return {
          outcome: "failed",
          scopedName,
          upstreamPath: skill.upstreamPath,
          error: mirrorRes.error,
        };
      }
    } else if (mirrorRes.data.assetDownloadUrl && mirrorRes.data.repoFullName) {
      releaseUrl = mirrorRes.data.assetDownloadUrl;
      githubRepoValue = mirrorRes.data.repoFullName;
    }
  }

  const nextStatus = skill.isDeprecatedFolder
    ? "deprecated"
    : existing?.status === "quarantined"
      ? "quarantined"
      : "published";

  const packagePayload = {
    name: scopedName,
    description: skill.description.slice(0, 500),
    latest_version: targetVersion,
    owner_id: SYSTEM_INDEXER_OWNER_ID,
    org_id: null,
    visibility: "public",
    github_repo: githubRepoValue,
    verified: effectiveSourceType === "mirrored",
    status: nextStatus,
    source_type: effectiveSourceType,
    claim_status: "unclaimed",
    upstream_repo: inspection.fullSlug,
    upstream_branch: inspection.branch,
    upstream_path: skill.upstreamPath,
    upstream_commit: inspection.commitSha,
    upstream_tree_sha: skill.treeSha,
    upstream_etag: inspection.etag,
    license: inspection.license,
    author_handle: authorHandle,
    last_synced_at: nowIso,
    updated_at: nowIso,
  };

  if (existing) {
    const { error: updErr } = await adminSupabase
      .from("packages")
      .update(packagePayload)
      .eq("id", existing.id);

    if (updErr) {
      return {
        outcome: "failed",
        scopedName,
        upstreamPath: skill.upstreamPath,
        error: isMissingColumnError(updErr)
          ? "Database migration 20261202_curated_hybrid_registry.sql must be applied first."
          : updErr.message,
      };
    }
  } else {
    const { error: insErr } = await adminSupabase
      .from("packages")
      .upsert(
        {
          ...packagePayload,
          total_downloads: 0,
        },
        { onConflict: "name" }
      );

    if (insErr) {
      return {
        outcome: "failed",
        scopedName,
        upstreamPath: skill.upstreamPath,
        error: isMissingColumnError(insErr)
          ? "Database migration 20261202_curated_hybrid_registry.sql must be applied first."
          : insErr.message,
      };
    }
  }

  const { data: existingVer } = await adminSupabase
    .from("package_versions")
    .select("id")
    .eq("package_name", scopedName)
    .eq("version", targetVersion)
    .maybeSingle();

  const versionRow = {
    package_name: scopedName,
    version: targetVersion,
    confirmed: true,
    github_release_url: releaseUrl,
    integrity: bundle.integrity,
    size_bytes: bundle.sizeBytes,
    file_count: bundle.fileCount,
    dependencies: {},
    published_by: CURATED_BOT_PUBLISHER,
    verified: effectiveSourceType === "mirrored",
  };

  if (existingVer) {
    await adminSupabase
      .from("package_versions")
      .update({
        github_release_url: releaseUrl,
        integrity: bundle.integrity,
        size_bytes: bundle.sizeBytes,
        file_count: bundle.fileCount,
        verified: effectiveSourceType === "mirrored",
      })
      .eq("id", existingVer.id);
  } else {
    await adminSupabase.from("package_versions").insert(versionRow);
  }

  await adminSupabase.from("audit_log").insert({
    actor_id: params.actorId || SYSTEM_INDEXER_OWNER_ID,
    action: existing ? "curated.sync" : "curated.import",
    target_type: "package",
    target_name: scopedName,
    metadata: {
      severity: warning ? "warning" : "info",
      email: params.actorEmail || "system@agentspm.dev",
      mode: effectiveSourceType,
      upstreamRepo: inspection.fullSlug,
      upstreamPath: skill.upstreamPath,
      upstreamCommit: inspection.commitSha,
      version: targetVersion,
      warning,
    },
  });

  return {
    outcome: existing ? "synced" : "published",
    scopedName,
    version: targetVersion,
    upstreamPath: skill.upstreamPath,
    sourceType: effectiveSourceType,
    integrity: bundle.integrity,
    releaseUrl,
    warning,
  };
}

export interface UpstreamSyncRepoReport {
  upstreamRepo: string;
  notModified: boolean;
  updated: number;
  unchanged: number;
  deprecated: number;
  skipped: number;
  blocked: number;
  failed: number;
  details: PublishCuratedOutcome[];
  error?: string;
}

/**
 * Checks unclaimed curated packages against their upstream GitHub repositories,
 * using ETag conditional requests (304) and subtree SHA diffing to sync changes cleanly.
 */
export async function syncCuratedUpstreamRepos(params: {
  adminSupabase: SupabaseClient;
  repoFilter?: string | null;
  actorId?: string | null;
  actorEmail?: string | null;
  maxRepos?: number;
  timeBudgetMs?: number;
}): Promise<{
  reposChecked: number;
  remainingRepos: number;
  reports: UpstreamSyncRepoReport[];
}> {
  const { adminSupabase, repoFilter } = params;

  let query = adminSupabase
    .from("packages")
    .select(
      "id, name, latest_version, source_type, claim_status, upstream_repo, upstream_branch, upstream_path, upstream_tree_sha, upstream_etag, status, last_synced_at"
    )
    .in("source_type", ["indexed", "mirrored"])
    .eq("claim_status", "unclaimed")
    .not("upstream_repo", "is", null);

  if (repoFilter) {
    const parsed = parseGithubRepoInput(repoFilter);
    const slugFilter = parsed ? parsed.fullSlug : repoFilter.trim();
    query = query.ilike("upstream_repo", slugFilter);
  }

  const { data: rows, error } = await query;
  if (error) {
    if (isMissingColumnError(error)) {
      throw new Error(
        "Database migration 20261202_curated_hybrid_registry.sql must be applied before syncing upstream repos."
      );
    }
    throw new Error(error.message);
  }

  const grouped = new Map<string, ExistingCuratedPackageRow[]>();
  for (const row of (rows || []) as ExistingCuratedPackageRow[]) {
    if (!row.upstream_repo) continue;
    const key = `${row.upstream_repo.toLowerCase()}::${row.upstream_branch || "main"}`;
    const list = grouped.get(key) || [];
    list.push(row);
    grouped.set(key, list);
  }

  // Prioritize repositories that have gone longest without a sync (null first).
  const getGroupLastSyncedMs = (group: ExistingCuratedPackageRow[]): number => {
    let oldest = Number.POSITIVE_INFINITY;
    for (const r of group) {
      if (!r.last_synced_at) return 0;
      const ms = Date.parse(r.last_synced_at);
      if (Number.isFinite(ms) && ms < oldest) oldest = ms;
    }
    return Number.isFinite(oldest) ? oldest : 0;
  };

  const orderedGroups = Array.from(grouped.values()).sort(
    (a, b) => getGroupLastSyncedMs(a) - getGroupLastSyncedMs(b)
  );

  const startedAt = Date.now();
  const maxRepos =
    typeof params.maxRepos === "number" && params.maxRepos > 0
      ? params.maxRepos
      : Number.POSITIVE_INFINITY;
  const deadlineMs =
    typeof params.timeBudgetMs === "number" && params.timeBudgetMs > 0
      ? startedAt + params.timeBudgetMs
      : Number.POSITIVE_INFINITY;

  const reports: UpstreamSyncRepoReport[] = [];

  for (let idx = 0; idx < orderedGroups.length; idx++) {
    if (reports.length >= maxRepos) break;
    if (reports.length > 0 && Date.now() >= deadlineMs) break;

    const groupRows = orderedGroups[idx];
    const sample = groupRows[0];
    const parsed = parseGithubRepoInput(sample.upstream_repo || "");
    if (!parsed) continue;

    const branch = sample.upstream_branch || "main";
    const etagToSend = groupRows.every((r) => Boolean(r.upstream_tree_sha))
      ? sample.upstream_etag || null
      : null;

    const report: UpstreamSyncRepoReport = {
      upstreamRepo: parsed.fullSlug,
      notModified: false,
      updated: 0,
      unchanged: 0,
      deprecated: 0,
      skipped: 0,
      blocked: 0,
      failed: 0,
      details: [],
    };

    try {
      const inspection = await inspectUpstreamRepository({
        owner: parsed.owner,
        repo: parsed.repo,
        branch,
        etag: etagToSend,
      });

      const nowIso = new Date().toISOString();

      if (inspection.notModified) {
        report.notModified = true;
        report.unchanged = groupRows.length;
        await adminSupabase
          .from("packages")
          .update({ last_synced_at: nowIso })
          .in(
            "id",
            groupRows.map((r) => r.id)
          );
        reports.push(report);
        continue;
      }

      const existingByPath = new Map<string, ExistingCuratedPackageRow>();
      for (const r of groupRows) {
        existingByPath.set(r.upstream_path || "", r);
      }

      for (const skill of inspection.skills) {
        const existingRow = existingByPath.get(skill.upstreamPath) || null;
        if (!existingRow) continue; // Only sync tracked packages in cron/repo refresh; new skills use import.

        const requestedMode: CuratedModeInput =
          existingRow.source_type === "mirrored" ? "mirrored" : "indexed";

        const outcome = await publishOrSyncCuratedSkill({
          adminSupabase,
          inspection,
          skill,
          requestedMode,
          isSync: true,
          actorId: params.actorId,
          actorEmail: params.actorEmail,
          existingByUpstream: existingRow,
        });

        report.details.push(outcome);
        if (outcome.outcome === "synced" || outcome.outcome === "published") report.updated++;
        else if (outcome.outcome === "unchanged") report.unchanged++;
        else if (outcome.outcome === "blocked_security") report.blocked++;
        else if (outcome.outcome === "failed") report.failed++;
        else report.skipped++;
      }

      // Deprecate tracked unclaimed skills whose upstream folder was deleted
      for (const row of groupRows) {
        const pathKey = row.upstream_path || "";
        if (!inspection.treePathsPresent.has(pathKey) && row.status !== "deprecated") {
          await adminSupabase
            .from("packages")
            .update({
              status: "deprecated",
              last_synced_at: nowIso,
              updated_at: nowIso,
            })
            .eq("id", row.id);

          await adminSupabase.from("audit_log").insert({
            actor_id: params.actorId || SYSTEM_INDEXER_OWNER_ID,
            action: "curated.upstream_removed",
            target_type: "package",
            target_name: row.name,
            metadata: {
              severity: "warning",
              upstreamRepo: parsed.fullSlug,
              upstreamPath: pathKey,
            },
          });

          report.deprecated++;
        }
      }
    } catch (err) {
      report.error = err instanceof Error ? err.message : "Failed inspecting upstream repo";
      report.failed = groupRows.length;
    }

    reports.push(report);
  }

  return {
    reposChecked: reports.length,
    remainingRepos: Math.max(0, orderedGroups.length - reports.length),
    reports,
  };
}
