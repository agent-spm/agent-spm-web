import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { requireAuthenticatedUser } from "@/lib/auth/server-auth";
import { getSupabaseServiceClient } from "@/lib/supabase/service";
import { getClientIp, publishApiLimiter } from "@/lib/security/rate-limit";
import { sanitizeIdentifier } from "@/lib/security/sanitize";
import { isMissingColumnError } from "@/lib/supabase/postgrest-errors";
import { buildNativePackageBundle } from "@/lib/packaging/deterministic-tgz";
import { scanSkillFiles } from "@/lib/security/skill-scanner";

const GITHUB_API = "https://api.github.com";
const GITHUB_ORG = process.env.GITHUB_ORG || "agent-spm-registry";
const SEMVER_REGEX = /^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/;

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIp(req);
    if (!publishApiLimiter.check(`pub:${ip}`)) {
      return NextResponse.json(
        { error: "Rate limit exceeded for publishing. Please wait a minute." },
        { status: 429 }
      );
    }

    const { ctx, errorResponse } = await requireAuthenticatedUser();
    if (errorResponse) return errorResponse;

    const cookieStore = await cookies();
    const adminSupabase = getSupabaseServiceClient();

    const body = await req.json().catch(() => ({}));
    const {
      name,
      scope,
      version = "1.0.0",
      description = "Autonomous agent procedural execution package.",
      license = "MIT",
      keywords = ["agent", "tool"],
      githubToken,
    } = body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return NextResponse.json({ error: "Skill name is required" }, { status: 400 });
    }

    if (!SEMVER_REGEX.test(String(version).trim())) {
      return NextResponse.json(
        { error: "Version must follow semantic versioning (e.g. 1.0.0)" },
        { status: 400 }
      );
    }

    const cleanPkgName = name
      .trim()
      .toLowerCase()
      .replace(/^@[^/]+\//, "")
      .replace(/[^a-z0-9-_]/g, "-");

    if (!cleanPkgName || cleanPkgName.length > 100) {
      return NextResponse.json({ error: "Invalid package name." }, { status: 400 });
    }

    // Derive authoritative scope slug from caller's verified handle or requested org membership
    const fallbackSlug = sanitizeIdentifier(ctx.githubHandle || ctx.user.email!.split("@")[0]);
    const requestedSlug = scope ? sanitizeIdentifier(String(scope)) : fallbackSlug;
    const targetScope = `@${requestedSlug}`;
    const scopedPkgName = `${targetScope}/${cleanPkgName}`;

    // Verify caller is authorized to publish under targetScope
    const isPersonalHandle =
      ctx.githubHandle && requestedSlug === sanitizeIdentifier(ctx.githubHandle);

    if (!isPersonalHandle && !ctx.isSuperAdmin) {
      const { data: orgRow } = await adminSupabase
        .from("organizations")
        .select("id")
        .eq("slug", requestedSlug)
        .maybeSingle();

      if (!orgRow) {
        return NextResponse.json(
          { error: `You do not own namespace ${targetScope}.` },
          { status: 403 }
        );
      }

      const { data: membership } = await adminSupabase
        .from("organization_members")
        .select("role")
        .eq("org_id", orgRow.id)
        .eq("user_id", ctx.publicUserId)
        .maybeSingle();

      if (!membership || !["owner", "admin", "member"].includes(membership.role)) {
        return NextResponse.json(
          { error: `Insufficient permissions to publish under ${targetScope}.` },
          { status: 403 }
        );
      }
    }

    const canonicalOwnerId = ctx.githubId || ctx.user.id;
    const isOwnedByCaller = (ownerId: string | null) =>
      ownerId !== null &&
      (ownerId === ctx.user.id ||
        ownerId === ctx.publicUserId ||
        (ctx.githubId && ownerId === ctx.githubId) ||
        ctx.isSuperAdmin);

    // Prevent package hijacking: check existing unscoped and scoped records
    const { data: existingScoped } = await adminSupabase
      .from("packages")
      .select("id, owner_id")
      .eq("name", scopedPkgName)
      .maybeSingle();

    if (existingScoped && !isOwnedByCaller(existingScoped.owner_id)) {
      return NextResponse.json(
        { error: `Package ${scopedPkgName} is owned by another developer.` },
        { status: 403 }
      );
    }

    // Isolate repo namespace cleanly by scope + package to avoid cross-tenant collisions
    const repoName = `${requestedSlug}--${cleanPkgName}`.replace(/[^a-z0-9._-]/g, "-");
    const repoFullName = `${GITHUB_ORG}/${repoName}`;

    const cleanVersion = String(version).trim();
    const rawSkillMd = typeof body.skillMarkdown === "string" ? body.skillMarkdown : "";
    const rawSpmYaml = typeof body.spmYaml === "string" ? body.spmYaml : "";
    if (rawSkillMd.length > 65536 || rawSpmYaml.length > 65536) {
      return NextResponse.json(
        { error: "Manifest or SKILL.md exceeds the 64 KB size limit." },
        { status: 400 }
      );
    }

    const safeKw = Array.isArray(keywords)
      ? keywords.slice(0, 12).map((k: unknown) => sanitizeIdentifier(String(k))).filter(Boolean)
      : ["agent", "tool"];

    const bundle = buildNativePackageBundle({
      scopedName: scopedPkgName,
      leafName: cleanPkgName,
      scope: targetScope,
      version: cleanVersion,
      description: String(description || "Autonomous agent procedural execution package."),
      license: String(license || "MIT"),
      keywords: safeKw,
      repoSlug: repoFullName,
      skillMarkdown: rawSkillMd,
      spmYaml: rawSpmYaml,
    });

    const scanReport = scanSkillFiles(bundle.files);
    if (!scanReport.passed) {
      return NextResponse.json(
        {
          error: `Security scan blocked publishing: ${scanReport.findings
            .filter((f) => f.severity === "blocker")
            .map((f) => f.message)
            .join(" ")}`,
          findings: scanReport.findings,
        },
        { status: 400 }
      );
    }

    // Only use authenticated user's GitHub OAuth token (or org token for verified org owner)
    const cookieGhToken = cookieStore.get("spm_gh_token")?.value;
    const tokenToUse =
      (typeof githubToken === "string" && githubToken.trim()) ||
      cookieGhToken ||
      (ctx.isSuperAdmin ? process.env.GITHUB_TOKEN : undefined);

    let githubProvisioned = false;
    let releaseUploaded = false;
    let uploadedAssetUrl: string | null = null;
    let githubError: string | null = null;

    if (tokenToUse) {
      try {
        const ghHeaders = {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${tokenToUse}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
        };

        const checkResp = await fetch(`${GITHUB_API}/repos/${repoFullName}`, {
          method: "GET",
          headers: ghHeaders,
        });

        if (checkResp.status === 404) {
          const createResp = await fetch(`${GITHUB_API}/orgs/${GITHUB_ORG}/repos`, {
            method: "POST",
            headers: ghHeaders,
            body: JSON.stringify({
              name: repoName,
              description: `SPM skill package: ${scopedPkgName}`,
              visibility: "public",
              auto_init: true,
              has_issues: false,
              has_wiki: false,
              has_projects: false,
            }),
          });

          if (createResp.ok) {
            githubProvisioned = true;
            await new Promise((resolve) => setTimeout(resolve, 600));
          } else {
            const errText = await createResp.text();
            githubError = `GitHub create repo failed (${createResp.status})`;
            console.warn("[Publish] GitHub repo creation notice:", errText);
          }
        } else if (checkResp.ok) {
          githubProvisioned = true;
        }

        if (githubProvisioned) {
          const commitFile = async (filePath: string, fileContent: string, commitMsg: string) => {
            let existingSha: string | undefined;
            const getRes = await fetch(`${GITHUB_API}/repos/${repoFullName}/contents/${filePath}`, {
              method: "GET",
              headers: ghHeaders,
            });
            if (getRes.ok) {
              const existingData = await getRes.json();
              existingSha = existingData.sha;
            }
            const putRes = await fetch(`${GITHUB_API}/repos/${repoFullName}/contents/${filePath}`, {
              method: "PUT",
              headers: ghHeaders,
              body: JSON.stringify({
                message: commitMsg,
                content: Buffer.from(fileContent, "utf8").toString("base64"),
                ...(existingSha ? { sha: existingSha } : {}),
              }),
            });
            if (!putRes.ok) {
              throw new Error(`GitHub content commit failed (${filePath}: HTTP ${putRes.status})`);
            }
          };

          await commitFile("SKILL.md", bundle.files["SKILL.md"], `feat(skill): add SKILL.md for ${scopedPkgName}`);
          await commitFile("spm.yaml", bundle.files["spm.yaml"], `feat(manifest): add spm.yaml for ${scopedPkgName}@${cleanVersion}`);
          await commitFile("README.md", bundle.files["README.md"], `docs: update README for ${scopedPkgName}`);

          // Create or reuse release tag and upload deterministic .tgz asset so CLI pulls pass integrity directly
          const tag = `v${cleanVersion}`;
          const assetName = `${cleanPkgName}-${cleanVersion}.tgz`;
          let releaseData: { upload_url?: string; assets?: Array<{ id: number; name: string }> } | null = null;

          const existingRelease = await fetch(
            `${GITHUB_API}/repos/${repoFullName}/releases/tags/${encodeURIComponent(tag)}`,
            { method: "GET", headers: ghHeaders }
          );

          if (existingRelease.ok) {
            releaseData = await existingRelease.json();
          } else if (existingRelease.status === 404) {
            const createRelease = await fetch(`${GITHUB_API}/repos/${repoFullName}/releases`, {
              method: "POST",
              headers: ghHeaders,
              body: JSON.stringify({
                tag_name: tag,
                name: `${scopedPkgName} ${tag}`,
                body: `Release for \`${scopedPkgName}@${cleanVersion}\`.`,
                draft: false,
                prerelease: false,
              }),
            });
            if (createRelease.ok) {
              releaseData = await createRelease.json();
            }
          }

          if (releaseData?.upload_url) {
            const existingAsset = releaseData.assets?.find((a) => a.name === assetName);
            if (existingAsset) {
              await fetch(`${GITHUB_API}/repos/${repoFullName}/releases/assets/${existingAsset.id}`, {
                method: "DELETE",
                headers: ghHeaders,
              });
            }

            const uploadBase = releaseData.upload_url.replace(/\{[^}]+\}/g, "");
            const uploadRes = await fetch(
              `${uploadBase}?name=${encodeURIComponent(assetName)}`,
              {
                method: "POST",
                headers: {
                  Accept: "application/vnd.github+json",
                  Authorization: `Bearer ${tokenToUse}`,
                  "X-GitHub-Api-Version": "2022-11-28",
                  "Content-Type": "application/gzip",
                },
                body: new Uint8Array(bundle.buffer),
              }
            );
            if (uploadRes.ok) {
              const assetJson = (await uploadRes.json()) as { browser_download_url?: string };
              if (assetJson.browser_download_url) {
                releaseUploaded = true;
                uploadedAssetUrl = assetJson.browser_download_url;
              }
            }
          }
        }
      } catch (err: unknown) {
        githubProvisioned = false;
        githubError = err instanceof Error ? err.message : "GitHub API error";
        console.warn("GitHub API error during provisioning:", err);
      }
    }

    // Resolve owning organization ID for strict tenant scoping
    const { data: targetOrgRow } = await adminSupabase
      .from("organizations")
      .select("id")
      .eq("slug", requestedSlug)
      .maybeSingle();

    const basePackagePayload = {
      name: scopedPkgName,
      description: String(description || "").slice(0, 500),
      latest_version: cleanVersion,
      owner_id: String(canonicalOwnerId),
      visibility: "public",
      github_repo: repoFullName,
      ...(existingScoped ? {} : { total_downloads: 0 }),
      verified: githubProvisioned,
      updated_at: new Date().toISOString(),
    };

    // Register package exclusively under authorized owner's scoped identifier + org_id
    let { error: pkgError } = await adminSupabase.from("packages").upsert(
      {
        ...basePackagePayload,
        ...(targetOrgRow?.id ? { org_id: targetOrgRow.id } : {}),
      },
      { onConflict: "name" }
    );

    // Graceful fallback if org_id column migration has not been applied yet
    if (isMissingColumnError(pkgError, "org_id")) {
      const retry = await adminSupabase.from("packages").upsert(basePackagePayload, {
        onConflict: "name",
      });
      pkgError = retry.error;
    }

    if (pkgError) {
      return NextResponse.json(
        { error: `Database error registering package: ${pkgError.message}` },
        { status: 500 }
      );
    }

    const releaseUrl = releaseUploaded
      ? uploadedAssetUrl ||
        `https://github.com/${repoFullName}/releases/download/v${cleanVersion}/${cleanPkgName}-${cleanVersion}.tgz`
      : null;

    const { data: existingScopedVer } = await adminSupabase
      .from("package_versions")
      .select("id")
      .eq("package_name", scopedPkgName)
      .eq("version", cleanVersion)
      .maybeSingle();

    if (!existingScopedVer) {
      await adminSupabase.from("package_versions").insert({
        package_name: scopedPkgName,
        version: cleanVersion,
        confirmed: true,
        github_release_url: releaseUrl,
        integrity: bundle.integrity,
        size_bytes: bundle.sizeBytes,
        file_count: bundle.fileCount,
        dependencies: {},
        published_by: String(canonicalOwnerId),
        verified: githubProvisioned,
      });
    } else {
      await adminSupabase
        .from("package_versions")
        .update({
          github_release_url: releaseUrl,
          integrity: bundle.integrity,
          size_bytes: bundle.sizeBytes,
          file_count: bundle.fileCount,
          verified: githubProvisioned,
        })
        .eq("id", existingScopedVer.id);
    }

    await adminSupabase.from("audit_log").insert({
      actor_id: ctx.publicUserId,
      action: `published: ${scopedPkgName}@${cleanVersion}`,
      target_type: "package",
      target_name: scopedPkgName,
      metadata: {
        severity: "info",
        email: ctx.user.email,
        integrity: bundle.integrity,
        releaseUploaded,
      },
    });

    return NextResponse.json({
      success: true,
      name: cleanPkgName,
      scope: targetScope,
      version: cleanVersion,
      repoFullName,
      repoUrl: `https://github.com/${repoFullName}`,
      installCmd: `spm install ${scopedPkgName}`,
      integrity: bundle.integrity,
      sizeBytes: bundle.sizeBytes,
      fileCount: bundle.fileCount,
      githubProvisioned,
      releaseUploaded,
      githubError,
    });
  } catch (error: unknown) {
    console.error("Publish route error:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to publish skill" },
      { status: 500 }
    );
  }
}
