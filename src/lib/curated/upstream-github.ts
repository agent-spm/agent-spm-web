import { createHash } from "node:crypto";
import { scanSkillFiles, type SkillScanReport } from "@/lib/security/skill-scanner";

const GITHUB_API = "https://api.github.com";
const PERMISSIVE_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Unlicense",
  "CC0-1.0",
  "0BSD",
]);

export interface ParsedGithubRepo {
  owner: string;
  repo: string;
  branch?: string;
  subpathFilter?: string;
  fullSlug: string;
}

export interface DiscoveredUpstreamSkill {
  skillName: string;
  scopedName: string;
  upstreamPath: string;
  treeSha: string;
  version: string;
  description: string;
  skillMarkdown: string;
  readmeMarkdown: string | null;
  scan: SkillScanReport;
  isDeprecatedFolder: boolean;
}

export interface UpstreamInspectionResult {
  notModified: boolean;
  owner: string;
  repo: string;
  fullSlug: string;
  branch: string;
  commitSha: string;
  etag: string | null;
  license: string;
  licensePermissiveForMirror: boolean;
  licenseText: string | null;
  repoDescription: string;
  skills: DiscoveredUpstreamSkill[];
  treePathsPresent: Set<string>;
  totalDiscovered?: number;
  truncated?: boolean;
}

/**
 * Parses GitHub repo inputs such as:
 * - https://github.com/mattpocock/skills
 * - https://github.com/mattpocock/skills/tree/main/skills/engineering/tdd
 * - mattpocock/skills
 */
export function parseGithubRepoInput(raw: string): ParsedGithubRepo | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let normalized = trimmed
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");

  if (normalized.includes("?")) {
    normalized = normalized.split("?")[0] || normalized;
  }
  if (normalized.includes("#")) {
    normalized = normalized.split("#")[0] || normalized;
  }

  const parts = normalized.split("/").filter(Boolean);
  if (parts.length < 2) return null;

  const owner = parts[0];
  const repo = parts[1];
  if (!/^[a-zA-Z0-9._-]+$/.test(owner) || !/^[a-zA-Z0-9._-]+$/.test(repo)) {
    return null;
  }

  let branch: string | undefined;
  let subpathFilter: string | undefined;

  if (parts[2] === "tree" && parts[3]) {
    branch = parts[3];
    if (parts.length > 4) {
      subpathFilter = parts.slice(4).join("/");
    }
  }

  return {
    owner,
    repo,
    branch,
    subpathFilter,
    fullSlug: `${owner}/${repo}`,
  };
}

export function isPermissiveMirrorLicense(spdxId?: string | null): boolean {
  if (!spdxId) return false;
  return PERMISSIVE_LICENSES.has(spdxId.trim());
}

/**
 * Parses YAML frontmatter (`--- ... ---`) from a SKILL.md document.
 */
export function parseSkillFrontmatter(markdown: string): {
  name?: string;
  description?: string;
  version?: string;
  license?: string;
  body: string;
} {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { body: markdown.trim() };
  }

  const rawYaml = match[1] || "";
  const body = (match[2] || "").trim();
  const fields: Record<string, string> = {};

  const lines = rawYaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if (val === ">" || val === "|") {
      const folded: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i++;
        folded.push(lines[i].trim());
      }
      val = folded.join(" ");
    } else {
      val = val.replace(/^["']|["']$/g, "");
    }
    if (val) fields[key] = val;
  }

  return {
    name: fields.name,
    description: fields.description,
    version: fields.version,
    license: fields.license,
    body,
  };
}

export function sanitizeSkillSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@[^/]+\//, "")
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

export function deriveSkillDescription(markdown: string, fallback: string): string {
  const fm = parseSkillFrontmatter(markdown);
  if (fm.description && fm.description.trim()) {
    return fm.description.trim().slice(0, 300);
  }
  const lines = fm.body.split(/\r?\n/).map((l) => l.trim());
  for (const line of lines) {
    if (!line || line.startsWith("#") || line.startsWith("```") || line.startsWith("---")) continue;
    return line.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").slice(0, 300);
  }
  return fallback.slice(0, 300);
}

/**
 * Computes a deterministic SHA-256 signature over the sorted path:blobSha entries
 * inside a single skill subfolder so monorepo edits to other folders are ignored.
 */
export function computeSubtreeSignature(
  entries: Array<{ path: string; sha: string }>
): string {
  const hash = createHash("sha256");
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  for (const e of sorted) {
    hash.update(`${e.path}:${e.sha}\n`);
  }
  return hash.digest("hex");
}

function compareSemverParts(a: string, b: string): number {
  const pa = a.split("-")[0].split(".").map((n) => Number(n) || 0);
  const pb = b.split("-")[0].split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function bumpPatchVersion(current: string): string {
  const core = current.split("-")[0];
  const [maj = 1, min = 0, pat = 0] = core.split(".").map((n) => Number(n) || 0);
  return `${maj}.${min}.${pat + 1}`;
}

export function resolveNextVersion(
  currentVersion: string,
  upstreamFrontmatterVersion?: string
): string {
  const semverRe = /^\d+\.\d+\.\d+$/;
  if (
    upstreamFrontmatterVersion &&
    semverRe.test(upstreamFrontmatterVersion.trim()) &&
    compareSemverParts(upstreamFrontmatterVersion.trim(), currentVersion) > 0
  ) {
    return upstreamFrontmatterVersion.trim();
  }
  return bumpPatchVersion(currentVersion);
}

function buildGithubReadHeaders(etag?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "agent-spm-curated-indexer",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (process.env.GITHUB_READ_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_READ_TOKEN}`;
  }
  if (etag) {
    headers["If-None-Match"] = etag;
  }
  return headers;
}

async function fetchRawGithubText(
  repoSlug: string,
  branch: string,
  filePath: string
): Promise<string | null> {
  try {
    const res = await fetch(
      `https://raw.githubusercontent.com/${repoSlug}/${encodeURIComponent(branch)}/${filePath}`,
      { cache: "no-store", signal: AbortSignal.timeout(4500) }
    );
    if (!res.ok) return null;
    const txt = await res.text();
    return txt.trim() ? txt : null;
  } catch {
    return null;
  }
}

/**
 * Inspects a public GitHub repository (including monorepos like mattpocock/skills),
 * discovers SKILL.md subfolders, reads LICENSE, and returns subtree SHAs + scan reports.
 */
export async function inspectUpstreamRepository(params: {
  owner: string;
  repo: string;
  branch?: string;
  subpathFilter?: string;
  etag?: string | null;
  selectedPaths?: Iterable<string>;
  maxSkills?: number;
}): Promise<UpstreamInspectionResult> {
  const fullSlug = `${params.owner}/${params.repo}`;
  const repoResp = await fetch(`${GITHUB_API}/repos/${fullSlug}`, {
    headers: buildGithubReadHeaders(),
    cache: "no-store",
    signal: AbortSignal.timeout(6000),
  });

  if (!repoResp.ok) {
    throw new Error(`Failed to fetch repository ${fullSlug} (GitHub HTTP ${repoResp.status})`);
  }

  const repoMeta = (await repoResp.json()) as {
    default_branch?: string;
    description?: string | null;
    private?: boolean;
    license?: { spdx_id?: string | null } | null;
  };

  if (repoMeta.private) {
    throw new Error(`Repository ${fullSlug} is private and cannot be publicly indexed.`);
  }

  const targetBranch = (params.branch || repoMeta.default_branch || "main").trim();
  const spdxId = repoMeta.license?.spdx_id && repoMeta.license.spdx_id !== "NOASSERTION"
    ? repoMeta.license.spdx_id
    : "UNKNOWN";

  const treeResp = await fetch(
    `${GITHUB_API}/repos/${fullSlug}/git/trees/${encodeURIComponent(targetBranch)}?recursive=1`,
    {
      headers: buildGithubReadHeaders(params.etag),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    }
  );

  if (treeResp.status === 304) {
    return {
      notModified: true,
      owner: params.owner,
      repo: params.repo,
      fullSlug,
      branch: targetBranch,
      commitSha: "",
      etag: params.etag || null,
      license: spdxId,
      licensePermissiveForMirror: isPermissiveMirrorLicense(spdxId),
      licenseText: null,
      repoDescription: repoMeta.description || "",
      skills: [],
      treePathsPresent: new Set<string>(),
    };
  }

  if (!treeResp.ok) {
    throw new Error(`Failed to inspect repository tree for ${fullSlug}@${targetBranch} (HTTP ${treeResp.status})`);
  }

  const nextEtag = treeResp.headers.get("etag");
  const treePayload = (await treeResp.json()) as {
    sha?: string;
    tree?: Array<{ path: string; type: string; sha: string }>;
  };

  let headCommitSha = "";
  try {
    const commitHeaders = buildGithubReadHeaders();
    commitHeaders.Accept = "application/vnd.github.sha";
    const commitResp = await fetch(
      `${GITHUB_API}/repos/${fullSlug}/commits/${encodeURIComponent(targetBranch)}`,
      {
        headers: commitHeaders,
        cache: "no-store",
        signal: AbortSignal.timeout(4000),
      }
    );
    if (commitResp.ok) {
      const shaText = (await commitResp.text()).trim();
      if (/^[a-f0-9]{40}$/i.test(shaText)) {
        headCommitSha = shaText;
      }
    }
  } catch {
    // Non-fatal fallback to branch name when commit lookup times out
  }
  const fetchRef = headCommitSha || targetBranch;

  const treeEntries = (treePayload.tree || []).filter((t) => t.type === "blob");
  const cleanFilter = params.subpathFilter?.replace(/^\/+|\/+$/g, "");

  // Find every SKILL.md folder
  const skillMdEntries = treeEntries.filter((entry) => {
    const fileName = entry.path.split("/").pop();
    if (fileName !== "SKILL.md") return false;
    if (cleanFilter) {
      return entry.path === `${cleanFilter}/SKILL.md` || entry.path.startsWith(`${cleanFilter}/`);
    }
    return true;
  });

  // Discover root license file
  const licenseEntry = treeEntries.find((e) =>
    /^(LICENSE|LICENSE\.md|LICENSE\.txt)$/i.test(e.path)
  );
  const licenseText = licenseEntry
    ? await fetchRawGithubText(fullSlug, fetchRef, licenseEntry.path)
    : null;

  const ownerScope = sanitizeSkillSlug(params.owner) || params.owner.toLowerCase();
  const treePathsPresent = new Set<string>();
  const skills: DiscoveredUpstreamSkill[] = [];
  const usedSlugs = new Set<string>();

  // Record every discovered directory upfront so sync deprecation and slug disambiguation remain accurate
  // even when fetching a subset (`selectedPaths`) or applying `maxSkills`.
  for (const entry of skillMdEntries) {
    const lastSlash = entry.path.lastIndexOf("/");
    const dirPath = lastSlash >= 0 ? entry.path.slice(0, lastSlash) : "";
    treePathsPresent.add(dirPath);
  }

  const selectedPathSet = params.selectedPaths
    ? new Set(Array.from(params.selectedPaths, (p) => String(p)))
    : null;

  const filteredEntries = selectedPathSet
    ? skillMdEntries.filter((entry) => {
        const lastSlash = entry.path.lastIndexOf("/");
        const dirPath = lastSlash >= 0 ? entry.path.slice(0, lastSlash) : "";
        return selectedPathSet.has(dirPath);
      })
    : skillMdEntries;

  const effectiveLimit =
    typeof params.maxSkills === "number" && params.maxSkills > 0
      ? params.maxSkills
      : 200;
  const totalDiscovered = skillMdEntries.length;
  const truncated = filteredEntries.length > effectiveLimit;
  const cappedEntries = filteredEntries.slice(0, effectiveLimit);
  const CONCURRENCY = 6;

  for (let i = 0; i < cappedEntries.length; i += CONCURRENCY) {
    const slice = cappedEntries.slice(i, i + CONCURRENCY);
    const batch = await Promise.all(
      slice.map(async (entry) => {
        const lastSlash = entry.path.lastIndexOf("/");
        const dirPath = lastSlash >= 0 ? entry.path.slice(0, lastSlash) : "";

        const folderEntries = treeEntries.filter((t) =>
          dirPath ? t.path.startsWith(`${dirPath}/`) : !t.path.includes("/")
        );
        const subtreeSha = computeSubtreeSignature(folderEntries);

        const skillMd = await fetchRawGithubText(fullSlug, fetchRef, entry.path);
        if (!skillMd) return null;

        const folderReadmePath = dirPath ? `${dirPath}/README.md` : "README.md";
        const hasFolderReadme = folderEntries.some((t) => t.path === folderReadmePath);
        const readmeMd = hasFolderReadme
          ? await fetchRawGithubText(fullSlug, fetchRef, folderReadmePath)
          : null;

        const fm = parseSkillFrontmatter(skillMd);
        const folderLeaf = dirPath ? dirPath.split("/").pop() || params.repo : params.repo;
        let baseSlug = sanitizeSkillSlug(fm.name || folderLeaf) || sanitizeSkillSlug(folderLeaf) || "skill";
        if (usedSlugs.has(baseSlug)) {
          const parentHint = dirPath.split("/").slice(-2).join("-");
          baseSlug = sanitizeSkillSlug(parentHint) || `${baseSlug}-${usedSlugs.size + 1}`;
        }
        usedSlugs.add(baseSlug);

        const version =
          fm.version && /^\d+\.\d+\.\d+$/.test(fm.version.trim())
            ? fm.version.trim()
            : "1.0.0";
        const description = deriveSkillDescription(
          skillMd,
          repoMeta.description || `Curated skill from ${fullSlug}.`
        );

        const scan = scanSkillFiles({
          "SKILL.md": skillMd,
          ...(readmeMd ? { "README.md": readmeMd } : {}),
        });

        return {
          skillName: baseSlug,
          scopedName: `@${ownerScope}/${baseSlug}`,
          upstreamPath: dirPath,
          treeSha: subtreeSha,
          version,
          description,
          skillMarkdown: skillMd,
          readmeMarkdown: readmeMd,
          scan,
          isDeprecatedFolder: /(^|\/)(deprecated|archived)(\/|$)/i.test(dirPath),
        } satisfies DiscoveredUpstreamSkill;
      })
    );

    for (const item of batch) {
      if (item) skills.push(item);
    }
  }

  return {
    notModified: false,
    owner: params.owner,
    repo: params.repo,
    fullSlug,
    branch: targetBranch,
    commitSha: headCommitSha || treePayload.sha || "",
    etag: nextEtag,
    license: spdxId,
    licensePermissiveForMirror: isPermissiveMirrorLicense(spdxId),
    licenseText,
    repoDescription: repoMeta.description || "",
    skills,
    treePathsPresent,
    totalDiscovered,
    truncated,
  };
}
