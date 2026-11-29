import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

export interface DeterministicTarEntry {
  path: string;
  content: Buffer | string;
}

const DANGEROUS_LIFECYCLE_SCRIPTS = new Set([
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "uninstall",
  "postuninstall",
  "prepublish",
  "prepare",
  "preprepare",
  "postprepare",
  "prepack",
  "postpack",
]);

/**
 * Computes raw 64-character lowercase hex SHA-256 matching spm-cli's NodeHasher.
 */
export function computeSha256Hex(buffer: Buffer | Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Strips lifecycle scripts from JSON manifest text before bundling or verification.
 */
export function stripLifecycleScriptsFromJson(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (parsed && typeof parsed.scripts === "object" && parsed.scripts !== null) {
      const cleanScripts: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(parsed.scripts as Record<string, unknown>)) {
        if (!DANGEROUS_LIFECYCLE_SCRIPTS.has(k)) {
          cleanScripts[k] = v;
        }
      }
      parsed.scripts = cleanScripts;
      return JSON.stringify(parsed, null, 2) + "\n";
    }
  } catch {
    // Non-JSON content is preserved untouched.
  }
  return rawJson;
}

/**
 * Builds a deterministic POSIX ustar .tar.gz buffer (fixed mtime=0, sorted entry paths).
 * Repeating this call on identical inputs yields byte-for-byte identical output & SHA-256.
 */
export function buildDeterministicTgz(entries: DeterministicTarEntry[]): {
  buffer: Buffer;
  integrity: string;
  sizeBytes: number;
  fileCount: number;
} {
  const normalizedEntries = entries
    .map((e) => {
      const cleanPath = e.path.replace(/^\/+/, "").replace(/\\/g, "/");
      if (!cleanPath || cleanPath.includes("..")) {
        throw new Error(`Unsafe tar entry path rejected: ${e.path}`);
      }
      const rawBuf = Buffer.isBuffer(e.content)
        ? e.content
        : Buffer.from(
            cleanPath.endsWith("/package.json") ||
              cleanPath.endsWith("/spm.json") ||
              cleanPath === "package.json" ||
              cleanPath === "spm.json"
              ? stripLifecycleScriptsFromJson(e.content)
              : e.content,
            "utf8"
          );
      return { path: cleanPath, content: rawBuf };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  const blocks: Buffer[] = [];
  const fixedMtimeOctal = "00000000000";

  for (const entry of normalizedEntries) {
    const header = Buffer.alloc(512, 0);
    const nameBuf = Buffer.from(entry.path.slice(0, 99), "utf8");
    nameBuf.copy(header, 0);

    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(entry.content.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    header.write(fixedMtimeOctal + "\0", 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write("0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");

    let checksum = 0;
    for (let i = 0; i < 512; i++) {
      checksum += header[i];
    }
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");

    blocks.push(header);

    if (entry.content.length > 0) {
      blocks.push(entry.content);
      const remainder = entry.content.length % 512;
      if (remainder !== 0) {
        blocks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }

  blocks.push(Buffer.alloc(1024, 0));
  const buffer = gzipSync(Buffer.concat(blocks), { level: 6 });

  return {
    buffer,
    integrity: computeSha256Hex(buffer),
    sizeBytes: buffer.length,
    fileCount: normalizedEntries.length,
  };
}

/**
 * Builds canonical curated package files + deterministic .tgz bundle so mirrored
 * and indexed downloads produce identical contents and SHA-256 digests.
 */
export function buildCuratedPackageBundle(input: {
  scopedName: string;
  leafName: string;
  version: string;
  description: string;
  license: string;
  authorHandle: string;
  upstreamRepo: string;
  upstreamBranch: string;
  upstreamPath: string;
  upstreamCommit: string;
  skillMarkdown: string;
  readmeMarkdown?: string | null;
  licenseText?: string | null;
}) {
  const safeDesc = input.description.replace(/"/g, '\\"').slice(0, 400);
  const upstreamUrl = input.upstreamPath
    ? `https://github.com/${input.upstreamRepo}/tree/${input.upstreamBranch}/${input.upstreamPath}`
    : `https://github.com/${input.upstreamRepo}`;

  const spmYaml = [
    `name: "${input.leafName}"`,
    `scope: "@${input.authorHandle}"`,
    `version: "${input.version}"`,
    `description: "${safeDesc}"`,
    `license: "${input.license}"`,
    `author: "${input.authorHandle}"`,
    `entry: "SKILL.md"`,
    `upstream:`,
    `  repo: "${input.upstreamRepo}"`,
    `  branch: "${input.upstreamBranch}"`,
    ...(input.upstreamPath ? [`  path: "${input.upstreamPath}"`] : []),
    ...(input.upstreamCommit ? [`  commit: "${input.upstreamCommit}"`] : []),
    `  url: "${upstreamUrl}"`,
    "",
  ].join("\n");

  const files: Record<string, string> = {
    "SKILL.md": input.skillMarkdown,
    "spm.yaml": spmYaml,
  };

  if (input.readmeMarkdown && input.readmeMarkdown.trim()) {
    files["README.md"] = input.readmeMarkdown;
  }

  if (input.licenseText && input.licenseText.trim()) {
    files["LICENSE"] = input.licenseText;
  }

  const tarEntries: DeterministicTarEntry[] = Object.entries(files).map(([name, content]) => ({
    path: `package/${name}`,
    content,
  }));

  const archive = buildDeterministicTgz(tarEntries);
  return {
    files,
    upstreamUrl,
    ...archive,
  };
}

/**
 * Builds deterministic .tgz bundles for native developer packages so web publishing,
 * GitHub Release uploads, and fallback `/api/packages/download` synthesis yield exact SHA-256 parity.
 */
export function buildNativePackageBundle(input: {
  scopedName: string;
  leafName: string;
  scope: string;
  version: string;
  description: string;
  license: string;
  keywords?: string[];
  repoSlug?: string | null;
  skillMarkdown?: string | null;
  spmYaml?: string | null;
  readmeMarkdown?: string | null;
  licenseText?: string | null;
}) {
  const safeDesc = (input.description || "Agent SPM skill package").slice(0, 500).replace(/"/g, '\\"');
  const safeLicense = (input.license || "MIT").trim() || "MIT";
  const keywords = (input.keywords || ["agent", "tool"]).slice(0, 12);

  const spmYaml =
    input.spmYaml && input.spmYaml.trim()
      ? input.spmYaml
      : [
          `name: ${JSON.stringify(input.leafName)}`,
          `scope: ${JSON.stringify(input.scope)}`,
          `version: ${JSON.stringify(input.version)}`,
          `description: "${safeDesc}"`,
          `license: ${JSON.stringify(safeLicense)}`,
          `entry: "SKILL.md"`,
          ...(input.repoSlug ? [`repository: "https://github.com/${input.repoSlug}"`] : []),
          ...(keywords.length > 0
            ? ["keywords:", ...keywords.map((k) => `  - ${JSON.stringify(k)}`)]
            : []),
          "",
        ].join("\n");

  const skillMarkdown =
    input.skillMarkdown && input.skillMarkdown.trim()
      ? input.skillMarkdown
      : [
          "---",
          `name: ${input.leafName}`,
          `description: "${safeDesc}"`,
          `version: "${input.version}"`,
          `license: "${safeLicense}"`,
          "---",
          "",
          `# ${input.scopedName}`,
          "",
          input.description || "Autonomous agent procedural execution package.",
          "",
          "## Quick Start",
          "```bash",
          `spm install ${input.scopedName}`,
          "```",
          "",
        ].join("\n");

  const readmeMarkdown =
    input.readmeMarkdown && input.readmeMarkdown.trim()
      ? input.readmeMarkdown
      : [
          `# ${input.scopedName}`,
          "",
          `> ${input.description || "Autonomous agent skill package."}`,
          "",
          "### Installation",
          "```bash",
          `spm install ${input.scopedName}`,
          "```",
          "",
        ].join("\n");

  const files: Record<string, string> = {
    "SKILL.md": skillMarkdown,
    "spm.yaml": spmYaml,
    "README.md": readmeMarkdown,
  };

  if (input.licenseText && input.licenseText.trim()) {
    files["LICENSE"] = input.licenseText;
  }

  const tarEntries: DeterministicTarEntry[] = Object.entries(files).map(([name, content]) => ({
    path: `package/${name}`,
    content,
  }));

  const archive = buildDeterministicTgz(tarEntries);
  return {
    files,
    ...archive,
  };
}
