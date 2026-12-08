import { NextRequest, NextResponse } from "next/server";
import dns from "node:dns";
import {
  buildCuratedPackageBundle,
  buildNativePackageBundle,
} from "@/lib/packaging/deterministic-tgz";
import { getSupabaseServiceClient } from "@/lib/supabase/service";
import { downloadApiLimiter, getClientIp } from "@/lib/security/rate-limit";

export const runtime = "nodejs";

try {
  dns.setDefaultResultOrder?.("ipv4first");
} catch {
  // Ignore if unsupported by runtime.
}

const VALID_PKG_REGEX = /^(@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/;
const VALID_VER_REGEX = /^[a-zA-Z0-9_.+-]{1,40}$/;
const VALID_REPO_REGEX = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const ALLOWED_GITHUB_HOSTS = new Set(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);

async function fetchTextWithTimeout(url: string, timeoutMs = 1200): Promise<string | null> {
  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

async function tryFetchGithubTarball(releaseUrl?: string | null): Promise<Buffer | null> {
  if (!releaseUrl) return null;
  try {
    const parsed = new URL(releaseUrl);
    if (parsed.protocol !== "https:" || !ALLOWED_GITHUB_HOSTS.has(parsed.hostname)) {
      return null;
    }

    const res = await fetch(parsed.toString(), {
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;

    const finalUrl = new URL(res.url);
    if (finalUrl.protocol !== "https:" || !ALLOWED_GITHUB_HOSTS.has(finalUrl.hostname)) {
      return null;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  const purpose = (
    request.headers.get("sec-purpose") ||
    request.headers.get("purpose") ||
    ""
  ).toLowerCase();
  if (purpose.includes("prefetch")) {
    return new NextResponse(null, { status: 204 });
  }

  const ip = getClientIp(request);
  if (!downloadApiLimiter.check(ip)) {
    return NextResponse.json(
      { error: "Download rate limit exceeded. Please try again shortly." },
      {
        status: 429,
        headers: {
          "Retry-After": "60",
        },
      }
    );
  }

  const rawPkg = (request.nextUrl.searchParams.get("package") || "").trim();
  const requestedVersion = (request.nextUrl.searchParams.get("version") || "latest").trim();

  if (!rawPkg || rawPkg.length > 160 || !VALID_PKG_REGEX.test(rawPkg)) {
    return NextResponse.json({ error: "Invalid package identifier." }, { status: 400 });
  }
  if (!VALID_VER_REGEX.test(requestedVersion)) {
    return NextResponse.json({ error: "Invalid package version." }, { status: 400 });
  }

  try {
    const supabase = getSupabaseServiceClient();

    // 1. Exact match on packages.name
    let { data: pkg } = await supabase
      .from("packages")
      .select("*")
      .eq("name", rawPkg)
      .maybeSingle();

    // 2. Scoped -> unscoped fallback
    if (!pkg && rawPkg.includes("/")) {
      const unscoped = rawPkg.split("/")[1];
      const fallback = await supabase
        .from("packages")
        .select("*")
        .eq("name", unscoped)
        .maybeSingle();
      if (fallback.data) pkg = fallback.data;
    }

    // 3. Unscoped -> scoped fallback
    if (!pkg && !rawPkg.includes("/")) {
      const fallback = await supabase
        .from("packages")
        .select("*")
        .like("name", `%/${rawPkg}`)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (fallback.data) pkg = fallback.data;
    }

    if (!pkg) {
      return NextResponse.json({ error: "Package not found." }, { status: 404 });
    }

    if (pkg.status === "quarantined") {
      return NextResponse.json(
        { error: "This package has been quarantined by platform moderation and is unavailable for download." },
        { status: 403 }
      );
    }

    if (pkg.visibility !== "public") {
      return NextResponse.json(
        { error: "Private packages must be installed with authenticated CLI credentials." },
        { status: 403 }
      );
    }

    const leafName = pkg.name.includes("/") ? pkg.name.split("/")[1] : pkg.name;
    const rawLeaf = rawPkg.includes("/") ? rawPkg.split("/")[1] : rawPkg;
    const candidateNames = Array.from(new Set([pkg.name, rawPkg, leafName, rawLeaf]));

    let verQuery = supabase
      .from("package_versions")
      .select("version, github_release_url, integrity, dependencies, size_bytes")
      .in("package_name", candidateNames)
      .eq("confirmed", true);

    if (requestedVersion === "latest") {
      verQuery = verQuery.order("created_at", { ascending: false }).limit(1);
    } else {
      verQuery = verQuery.eq("version", requestedVersion).limit(1);
    }

    const { data: versions, error: verError } = await verQuery;
    const resolvedVer = versions?.[0];
    if (verError || !resolvedVer) {
      return NextResponse.json({ error: "Package version not found." }, { status: 404 });
    }

    // Check upstream GitHub Release tarball first; if 404/missing, synthesize clean archive from GitHub files/metadata.
    let tarballBuffer = await tryFetchGithubTarball(resolvedVer.github_release_url);
    let tarballSource = "github-release";

    if (!tarballBuffer) {
      tarballSource = "registry-archive";
      const upstreamRepoRaw =
        typeof pkg.upstream_repo === "string" && VALID_REPO_REGEX.test(pkg.upstream_repo.trim())
          ? pkg.upstream_repo.trim()
          : "";
      const fallbackRepoSlug = VALID_REPO_REGEX.test((pkg.github_repo || "").trim())
        ? (pkg.github_repo || "").trim()
        : "";
      const repoSlug = upstreamRepoRaw || fallbackRepoSlug;
      const ref =
        (typeof pkg.upstream_commit === "string" && /^[a-f0-9]{40}$/i.test(pkg.upstream_commit.trim())
          ? pkg.upstream_commit.trim()
          : "") ||
        (typeof pkg.upstream_branch === "string" && pkg.upstream_branch.trim()
          ? pkg.upstream_branch.trim()
          : "main");
      const upstreamPath =
        typeof pkg.upstream_path === "string"
          ? pkg.upstream_path.trim().replace(/^\/+|\/+$/g, "")
          : "";
      const pathPrefix = upstreamPath ? `${upstreamPath}/` : "";
      const encodedRef = encodeURIComponent(ref);
      const isCuratedSource =
        pkg.source_type === "indexed" || pkg.source_type === "mirrored";

      const [skillMd, readmeMd, spmYamlTxt, licenseTxt] = repoSlug
        ? await Promise.all([
            fetchTextWithTimeout(
              `https://raw.githubusercontent.com/${repoSlug}/${encodedRef}/${pathPrefix}SKILL.md`,
              3000
            ),
            fetchTextWithTimeout(
              `https://raw.githubusercontent.com/${repoSlug}/${encodedRef}/${pathPrefix}README.md`,
              2500
            ),
            !isCuratedSource
              ? fetchTextWithTimeout(
                  `https://raw.githubusercontent.com/${repoSlug}/${encodedRef}/${pathPrefix}spm.yaml`,
                  2000
                )
              : Promise.resolve(null),
            isCuratedSource
              ? fetchTextWithTimeout(
                  `https://raw.githubusercontent.com/${repoSlug}/${encodedRef}/LICENSE`,
                  2000
                ).then(
                  (txt) =>
                    txt ??
                    fetchTextWithTimeout(
                      `https://raw.githubusercontent.com/${repoSlug}/${encodedRef}/LICENSE.md`,
                      1500
                    )
                )
              : Promise.resolve(null),
          ])
        : [null, null, null, null];

      if (isCuratedSource && repoSlug && skillMd) {
        const authorHandle =
          (typeof pkg.author_handle === "string" && pkg.author_handle.trim()) ||
          repoSlug.split("/")[0]?.toLowerCase() ||
          "upstream";
        const bundled = buildCuratedPackageBundle({
          scopedName: pkg.name,
          leafName,
          version: String(resolvedVer.version),
          description: pkg.description || "Agent SPM curated skill package",
          license: typeof pkg.license === "string" && pkg.license.trim() ? pkg.license.trim() : "UNKNOWN",
          authorHandle,
          upstreamRepo: repoSlug,
          upstreamBranch:
            typeof pkg.upstream_branch === "string" && pkg.upstream_branch.trim()
              ? pkg.upstream_branch.trim()
              : "main",
          upstreamPath,
          upstreamCommit: typeof pkg.upstream_commit === "string" ? pkg.upstream_commit : "",
          skillMarkdown: skillMd,
          readmeMarkdown: readmeMd,
          licenseText: licenseTxt,
        });
        tarballBuffer = bundled.buffer;
      } else {
        const pkgScope =
          pkg.name.startsWith("@") && pkg.name.includes("/")
            ? pkg.name.split("/")[0]
            : "@agent-spm";
        const nativeBundled = buildNativePackageBundle({
          scopedName: pkg.name,
          leafName,
          scope: pkgScope,
          version: String(resolvedVer.version),
          description: pkg.description || "Autonomous agent skill package from Agent SPM Registry.",
          license:
            typeof pkg.license === "string" && pkg.license.trim()
              ? pkg.license.trim()
              : "MIT",
          repoSlug: repoSlug || null,
          skillMarkdown: skillMd,
          spmYaml: spmYamlTxt,
          readmeMarkdown: readmeMd,
          licenseText: licenseTxt,
        });
        tarballBuffer = nativeBundled.buffer;
      }
    }

    // Atomically increment download counters across scoped/unscoped mirrors
    const { data: updatedDownloads, error: rpcError } = await supabase.rpc(
      "increment_package_downloads",
      {
        p_package_id: pkg.id,
        p_owner_id: pkg.owner_id ?? null,
        p_github_repo: pkg.github_repo ?? null,
      }
    );
    if (rpcError) {
      console.warn("[DownloadRoute] increment_package_downloads warning:", rpcError.message);
    }

    const safeFileLeaf = leafName.replace(/[^a-zA-Z0-9._-]/g, "-");
    const safeFileVer = String(resolvedVer.version).replace(/[^a-zA-Z0-9._-]/g, "-");
    const filename = `${safeFileLeaf}-${safeFileVer}.tgz`;

    return new NextResponse(new Uint8Array(tarballBuffer), {
      status: 200,
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(tarballBuffer.length),
        "Cache-Control": "no-store, max-age=0",
        "X-Download-Count": String(
          typeof updatedDownloads === "number" ? updatedDownloads : (pkg.total_downloads ?? 0) + 1
        ),
        "X-Tarball-Source": tarballSource,
      },
    });
  } catch (err) {
    console.warn(
      "[DownloadRoute] Failed to serve package tarball:",
      err instanceof Error ? err.message : String(err)
    );
    return NextResponse.json({ error: "Failed to prepare package download." }, { status: 500 });
  }
}
