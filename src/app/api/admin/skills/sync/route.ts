import { NextRequest, NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/auth/admin-guard";
import { syncCuratedUpstreamRepos } from "@/lib/curated/hybrid-publisher";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST /api/admin/skills/sync
 *
 * Strictly Super-Admin only. Manually checks upstream GitHub repositories for
 * unclaimed curated skills and publishes patch updates when subtree SHAs change.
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
    const body = (await req.json().catch(() => ({}))) as { repoSlug?: string };
    const syncResult = await syncCuratedUpstreamRepos({
      adminSupabase,
      repoFilter: typeof body.repoSlug === "string" && body.repoSlug.trim() ? body.repoSlug.trim() : null,
      actorId: ctx.publicUserId,
      actorEmail: ctx.user.email,
    });

    await adminSupabase.from("audit_log").insert({
      actor_id: ctx.publicUserId,
      action: "admin.upstream_sync",
      target_type: "registry",
      target_name: `${syncResult.reposChecked} upstream repositories`,
      metadata: {
        severity: "info",
        email: ctx.user.email,
        reposChecked: syncResult.reposChecked,
        updated: syncResult.reports.reduce((acc, r) => acc + r.updated, 0),
        unchanged: syncResult.reports.reduce((acc, r) => acc + r.unchanged, 0),
        deprecated: syncResult.reports.reduce((acc, r) => acc + r.deprecated, 0),
      },
    });

    return NextResponse.json({
      success: true,
      ...syncResult,
    });
  } catch (err) {
    console.error("[Admin Curated Sync] Error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to sync upstream repositories." },
      { status: 500 }
    );
  }
}
