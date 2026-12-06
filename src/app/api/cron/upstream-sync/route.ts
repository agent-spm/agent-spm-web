import { NextRequest, NextResponse } from "next/server";
import { verifyBearerSecret } from "@/lib/security/cron-auth";
import { getSupabaseServiceClient } from "@/lib/supabase/service";
import {
  SYSTEM_INDEXER_OWNER_ID,
  syncCuratedUpstreamRepos,
} from "@/lib/curated/hybrid-publisher";

export const runtime = "nodejs";
export const maxDuration = 60;

async function handleCronSync(req: NextRequest) {
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret || !expectedSecret.trim()) {
    return NextResponse.json(
      { error: "CRON_SECRET environment variable is not configured." },
      { status: 503 }
    );
  }

  const authHeader = req.headers.get("authorization");
  if (!verifyBearerSecret(authHeader, expectedSecret)) {
    return NextResponse.json({ error: "Unauthorized cron invocation." }, { status: 401 });
  }

  try {
    const adminSupabase = getSupabaseServiceClient();
    const syncResult = await syncCuratedUpstreamRepos({
      adminSupabase,
      actorId: SYSTEM_INDEXER_OWNER_ID,
      actorEmail: "cron@agent-spm.com",
      timeBudgetMs: 42_000,
    });

    return NextResponse.json({
      success: true,
      ...syncResult,
    });
  } catch (err) {
    console.error("[Cron Upstream Sync] Error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Upstream sync job failed." },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return handleCronSync(req);
}

export async function POST(req: NextRequest) {
  return handleCronSync(req);
}
