import { NextRequest, NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/auth/admin-guard";
import {
  inspectUpstreamRepository,
  parseGithubRepoInput,
} from "@/lib/curated/upstream-github";
import {
  publishOrSyncCuratedSkill,
  resolveHybridSourceType,
  type CuratedModeInput,
  type PublishCuratedOutcome,
} from "@/lib/curated/hybrid-publisher";

export const runtime = "nodejs";
export const maxDuration = 60;

function normalizeMode(raw: unknown): CuratedModeInput {
  if (raw === "mirrored" || raw === "indexed" || raw === "auto") {
    return raw;
  }
  return "auto";
}

/**
 * POST /api/admin/skills/import
 *
 * Strictly Super-Admin only. Supports two actions:
 * - action="inspect": scans a public GitHub repo (including monorepos), license, and security findings
 * - action="import": publishes/mirrors selected skills using the agent-spm[bot] hybrid pipeline
 */
export async function POST(req: NextRequest) {
  const { ctx, adminSupabase, errorResponse } = await requireSuperAdmin();
  if (errorResponse || !ctx || !adminSupabase) {
    return (
      errorResponse ||
      NextResponse.json({ error: "Forbidden: Super-Admin privileges required." }, { status: 403 })
    );
  }

  try {
    const body = (await req.json()) as {
      action?: string;
      repoInput?: string;
      branch?: string;
      mode?: string;
      selectedPaths?: unknown;
    };

    const action = body.action === "import" ? "import" : "inspect";
    const parsed = parseGithubRepoInput(String(body.repoInput || ""));
    if (!parsed) {
      return NextResponse.json(
        {
          error:
            "Invalid GitHub repository input. Enter `owner/repo` or a full `https://github.com/owner/repo` URL.",
        },
        { status: 400 }
      );
    }

    const selectedPathsList = Array.isArray(body.selectedPaths)
      ? body.selectedPaths.map((p) => String(p))
      : null;

    const inspection = await inspectUpstreamRepository({
      owner: parsed.owner,
      repo: parsed.repo,
      branch: typeof body.branch === "string" && body.branch.trim() ? body.branch.trim() : parsed.branch,
      subpathFilter: parsed.subpathFilter,
      selectedPaths: action === "import" && selectedPathsList ? selectedPathsList : undefined,
    });

    if (inspection.skills.length === 0) {
      return NextResponse.json(
        {
          error: `No SKILL.md manifests found in ${inspection.fullSlug}@${inspection.branch}${
            parsed.subpathFilter ? `/${parsed.subpathFilter}` : ""
          }.`,
        },
        { status: 404 }
      );
    }

    const requestedMode = normalizeMode(body.mode);
    const policyPreview = resolveHybridSourceType(
      requestedMode,
      inspection.licensePermissiveForMirror
    );

    if (action === "inspect") {
      return NextResponse.json({
        success: true,
        repo: {
          owner: inspection.owner,
          repo: inspection.repo,
          fullSlug: inspection.fullSlug,
          branch: inspection.branch,
          commitSha: inspection.commitSha,
          license: inspection.license,
          licensePermissiveForMirror: inspection.licensePermissiveForMirror,
          recommendedMode: inspection.licensePermissiveForMirror ? "mirrored" : "indexed",
          effectiveMode: policyPreview.sourceType,
          downgradedReason: policyPreview.downgradedReason,
          description: inspection.repoDescription,
          totalDiscovered: inspection.totalDiscovered ?? inspection.skills.length,
          truncated: Boolean(inspection.truncated),
        },
        skills: inspection.skills.map((s) => ({
          skillName: s.skillName,
          scopedName: s.scopedName,
          upstreamPath: s.upstreamPath,
          treeSha: s.treeSha,
          version: s.version,
          description: s.description,
          isDeprecatedFolder: s.isDeprecatedFolder,
          scan: s.scan,
        })),
      });
    }

    const selectedSet = selectedPathsList ? new Set(selectedPathsList) : null;

    const skillsToImport = selectedSet
      ? inspection.skills.filter((s) => selectedSet.has(s.upstreamPath))
      : inspection.skills;

    if (skillsToImport.length === 0) {
      return NextResponse.json(
        { error: "No matching skills selected for import." },
        { status: 400 }
      );
    }

    const results: PublishCuratedOutcome[] = [];
    const CONCURRENCY = 3;

    for (let i = 0; i < skillsToImport.length; i += CONCURRENCY) {
      const batch = skillsToImport.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(
        batch.map((skill) =>
          publishOrSyncCuratedSkill({
            adminSupabase,
            inspection,
            skill,
            requestedMode,
            isSync: false,
            actorId: ctx.publicUserId,
            actorEmail: ctx.user.email,
          })
        )
      );
      results.push(...batchResults);
    }

    const summary = {
      published: results.filter((r) => r.outcome === "published" || r.outcome === "synced").length,
      skipped: results.filter(
        (r) => r.outcome === "skipped_claimed" || r.outcome === "skipped_collision"
      ).length,
      blocked: results.filter((r) => r.outcome === "blocked_security").length,
      failed: results.filter((r) => r.outcome === "failed").length,
    };

    return NextResponse.json({
      success: summary.failed === 0 && summary.published > 0,
      repo: {
        fullSlug: inspection.fullSlug,
        branch: inspection.branch,
        license: inspection.license,
        effectiveMode: policyPreview.sourceType,
      },
      summary,
      results,
    });
  } catch (err) {
    console.error("[Admin Curated Import] Error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to inspect or import GitHub repository." },
      { status: 500 }
    );
  }
}
