const GITHUB_API = "https://api.github.com";

export interface ClaimAuthorizationResult {
  authorized: boolean;
  reason: string;
  verificationMethod?: "github-oauth-permissions" | "github-identity-owner";
}

/**
 * Verifies whether the authenticated user (with Supabase-verified `githubHandle` and optional
 * GitHub OAuth `ghToken`) owns or holds push/admin permission on `upstreamRepo` (`owner/repo`).
 */
export async function verifyUpstreamClaimAuthorization(params: {
  upstreamRepo: string;
  githubHandle?: string | null;
  ghToken?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<ClaimAuthorizationResult> {
  const fetchFn = params.fetchImpl || fetch;
  const normalizedHandle = params.githubHandle?.trim().toLowerCase() || "";
  if (!normalizedHandle) {
    return {
      authorized: false,
      reason: "Sign in with a GitHub account to claim ownership of an indexed repository.",
    };
  }

  const repoMatch = params.upstreamRepo.trim().match(/^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)$/);
  if (!repoMatch) {
    return {
      authorized: false,
      reason: "Package does not reference a valid upstream GitHub repository.",
    };
  }
  const canonicalRepo = `${repoMatch[1]}/${repoMatch[2]}`;

  if (params.ghToken && params.ghToken.trim()) {
    const authHeaders = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${params.ghToken.trim()}`,
      "User-Agent": "agent-spm-claim-verifier",
      "X-GitHub-Api-Version": "2022-11-28",
    };

    const [userRes, repoRes] = await Promise.all([
      fetchFn(`${GITHUB_API}/user`, {
        headers: authHeaders,
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      }),
      fetchFn(`${GITHUB_API}/repos/${canonicalRepo}`, {
        headers: authHeaders,
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      }),
    ]);

    if (!userRes.ok) {
      return {
        authorized: false,
        reason: "Your GitHub OAuth token has expired. Sign out and sign in with GitHub again to claim.",
      };
    }

    const userJson = (await userRes.json()) as { login?: string };
    const tokenLogin = userJson.login?.trim().toLowerCase() || "";
    if (!tokenLogin || tokenLogin !== normalizedHandle) {
      return {
        authorized: false,
        reason: "GitHub token identity does not match your authenticated session.",
      };
    }

    if (!repoRes.ok) {
      return {
        authorized: false,
        reason: `Unable to verify repository permissions on ${canonicalRepo} (HTTP ${repoRes.status}).`,
      };
    }

    const repoJson = (await repoRes.json()) as {
      owner?: { login?: string };
      permissions?: { admin?: boolean; maintain?: boolean; push?: boolean };
    };

    const isDirectOwner = repoJson.owner?.login?.toLowerCase() === normalizedHandle;
    const hasWriteOrAdmin = Boolean(
      repoJson.permissions?.admin || repoJson.permissions?.maintain || repoJson.permissions?.push
    );

    if (isDirectOwner || hasWriteOrAdmin) {
      return {
        authorized: true,
        reason: `Verified GitHub repository access for @${normalizedHandle} on ${canonicalRepo}.`,
        verificationMethod: "github-oauth-permissions",
      };
    }

    return {
      authorized: false,
      reason: `GitHub account @${normalizedHandle} does not have admin or write permissions on ${canonicalRepo}.`,
    };
  }

  // Fallback without provider OAuth cookie: strictly allow direct personal repo owner verified by Supabase GitHub identity.
  const publicHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "agent-spm-claim-verifier",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (process.env.GITHUB_READ_TOKEN) {
    publicHeaders.Authorization = `Bearer ${process.env.GITHUB_READ_TOKEN}`;
  }

  const publicRepoRes = await fetchFn(`${GITHUB_API}/repos/${canonicalRepo}`, {
    headers: publicHeaders,
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });

  if (!publicRepoRes.ok) {
    return {
      authorized: false,
      reason: `Could not verify ${canonicalRepo} on GitHub (HTTP ${publicRepoRes.status}).`,
    };
  }

  const publicRepo = (await publicRepoRes.json()) as {
    owner?: { login?: string; type?: string };
  };

  if (
    publicRepo.owner?.type !== "Organization" &&
    publicRepo.owner?.login?.toLowerCase() === normalizedHandle
  ) {
    return {
      authorized: true,
      reason: `Verified personal GitHub ownership for @${normalizedHandle} on ${canonicalRepo}.`,
      verificationMethod: "github-identity-owner",
    };
  }

  return {
    authorized: false,
    reason: `Re-authenticate with GitHub OAuth so we can verify your repository maintainer permissions on ${canonicalRepo}.`,
  };
}
