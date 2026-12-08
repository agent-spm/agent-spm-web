import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@/lib/auth/server-auth";
import { verifyUpstreamClaimAuthorization } from "@/lib/curated/claim-verifier";
import { invokeCuratedMirrorEdgeFunction } from "@/lib/curated/hybrid-publisher";
import { isMissingColumnError } from "@/lib/supabase/postgrest-errors";
import { getSupabaseServiceClient } from "@/lib/supabase/service";

export const runtime = "nodejs";

/**
 * POST /api/packages/claim
 *
 * Allows a verified upstream GitHub repository owner/maintainer to claim an
 * indexed or mirrored curated package, transferring ownership and halting auto-sync.
 */
export async function POST(req: NextRequest) {
  const { ctx, errorResponse } = await requireAuthenticatedUser();
  if (errorResponse || !ctx) {
    return (
      errorResponse ||
      NextResponse.json({ error: "Authentication required." }, { status: 401 })
    );
  }

  try {
    const body = (await req.json()) as { packageName?: string };
    const packageName = String(body.packageName || "").trim();
    if (!packageName) {
      return NextResponse.json({ error: "packageName is required." }, { status: 400 });
    }

    const adminSupabase = getSupabaseServiceClient();
    const { data: pkg, error: pkgErr } = await adminSupabase
      .from("packages")
      .select(
        "id, name, owner_id, source_type, claim_status, upstream_repo, github_repo"
      )
      .eq("name", packageName)
      .maybeSingle();

    if (pkgErr) {
      if (isMissingColumnError(pkgErr)) {
        return NextResponse.json(
          {
            error:
              "Curated claim schema is not yet applied. Run migration 20261202_curated_hybrid_registry.sql.",
          },
          { status: 503 }
        );
      }
      return NextResponse.json({ error: pkgErr.message }, { status: 500 });
    }

    if (!pkg) {
      return NextResponse.json({ error: `Package ${packageName} not found.` }, { status: 404 });
    }

    if (pkg.claim_status === "claimed" || (pkg.source_type !== "indexed" && pkg.source_type !== "mirrored")) {
      return NextResponse.json(
        { error: "This package is already claimed or natively published." },
        { status: 409 }
      );
    }

    if (!pkg.upstream_repo) {
      return NextResponse.json(
        { error: "Package lacks upstream GitHub provenance and cannot be self-claimed." },
        { status: 400 }
      );
    }

    const cookieStore = await cookies();
    const ghToken = cookieStore.get("spm_gh_token")?.value;

    const authCheck = await verifyUpstreamClaimAuthorization({
      upstreamRepo: pkg.upstream_repo,
      githubHandle: ctx.githubHandle,
      ghToken,
    });

    if (!authCheck.authorized) {
      return NextResponse.json({ error: authCheck.reason }, { status: 403 });
    }

    // Look up claimant's primary organization (if any) so package shows cleanly in their workspace
    const { data: orgMem } = await adminSupabase
      .from("organization_members")
      .select("org_id, role")
      .eq("user_id", ctx.publicUserId)
      .in("role", ["owner", "admin"])
      .limit(1)
      .maybeSingle();

    const nowIso = new Date().toISOString();
    const { data: updatedRows, error: updErr } = await adminSupabase
      .from("packages")
      .update({
        owner_id: String(ctx.publicUserId),
        org_id: orgMem?.org_id || null,
        claim_status: "claimed",
        verified: true,
        updated_at: nowIso,
      })
      .eq("id", pkg.id)
      .eq("claim_status", "unclaimed")
      .select("id, name, source_type, github_repo");

    if (updErr) {
      return NextResponse.json({ error: updErr.message }, { status: 500 });
    }

    if (!updatedRows || updatedRows.length === 0) {
      return NextResponse.json(
        { error: "Package was claimed by another authorized user just now." },
        { status: 409 }
      );
    }

    // Best-effort grant collaborator access on the bot-managed mirror repo
    let mirrorAccessGranted = false;
    let mirrorWarning: string | undefined;
    if (pkg.source_type === "mirrored" && pkg.github_repo && ctx.githubHandle) {
      const mirrorRepoLeaf = pkg.github_repo.includes("/")
        ? pkg.github_repo.split("/")[1]
        : pkg.github_repo;
      const grantRes = await invokeCuratedMirrorEdgeFunction({
        action: "grant_claim_access",
        repoName: mirrorRepoLeaf,
        targetUsername: ctx.githubHandle,
      });
      if (grantRes.ok) {
        mirrorAccessGranted = true;
      } else {
        mirrorWarning = `Package claimed in registry; mirror repository collaborator grant deferred (${grantRes.error}).`;
      }
    }

    await adminSupabase.from("audit_log").insert({
      actor_id: ctx.publicUserId,
      action: "curated.claim",
      target_type: "package",
      target_name: pkg.name,
      metadata: {
        severity: "info",
        email: ctx.user.email,
        githubHandle: ctx.githubHandle,
        upstreamRepo: pkg.upstream_repo,
        verificationMethod: authCheck.verificationMethod,
        mirrorAccessGranted,
      },
    });

    return NextResponse.json({
      success: true,
      packageName: pkg.name,
      claimedBy: ctx.githubHandle,
      verificationMethod: authCheck.verificationMethod,
      mirrorAccessGranted,
      ...(mirrorWarning ? { warning: mirrorWarning } : {}),
    });
  } catch (err) {
    console.error("[Package Claim] Error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to process package claim." },
      { status: 500 }
    );
  }
}
