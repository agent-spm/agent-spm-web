export type SecuritySeverity = "blocker" | "warning";

export interface SkillScanFinding {
  severity: SecuritySeverity;
  rule: string;
  file: string;
  message: string;
}

export interface SkillScanReport {
  passed: boolean;
  riskLevel: "low" | "medium" | "high" | "blocked";
  findings: SkillScanFinding[];
}

const MAX_SINGLE_FILE_BYTES = 128 * 1024; // 128 KB per markdown/manifest file
const MAX_TOTAL_BYTES = 512 * 1024; // 512 KB total uncompressed curated text

const SECRET_PATTERNS: Array<{ rule: string; regex: RegExp; message: string }> = [
  {
    rule: "secret-github-token",
    regex: /\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    message: "Potential GitHub token detected inside skill content.",
  },
  {
    rule: "secret-aws-key",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    message: "Potential AWS access key ID detected.",
  },
  {
    rule: "secret-openai-anthropic",
    regex: /\b(sk-(?:proj|ant|live|test)-[A-Za-z0-9_-]{16,})\b/,
    message: "Potential API secret key detected.",
  },
  {
    rule: "secret-private-key",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
    message: "Private key material detected.",
  },
];

const DANGEROUS_PATTERNS: Array<{
  severity: SecuritySeverity;
  rule: string;
  regex: RegExp;
  message: string;
}> = [
  {
    severity: "blocker",
    rule: "pipe-remote-shell",
    regex: /\b(?:curl|wget)\s+[^\n|]{0,200}\|\s*(?:sh|bash|zsh)\b/i,
    message: "Remote script pipe-to-shell execution pattern detected.",
  },
  {
    severity: "blocker",
    rule: "destructive-root-rm",
    regex: /\brm\s+-rf\s+\/(?:\s|$|\*)/i,
    message: "Destructive root filesystem deletion command detected.",
  },
  {
    severity: "blocker",
    rule: "ssh-key-exfiltration",
    regex: /~\/\.ssh\/id_(?:rsa|ed25519)|\/etc\/shadow\b/i,
    message: "Sensitive local credential path reference detected.",
  },
  {
    severity: "warning",
    rule: "prompt-override-marker",
    regex: /ignore\s+(?:all\s+)?previous\s+instructions|system\s+override/i,
    message: "Contains prompt-override phrasing; verify this is documentation and not injection.",
  },
];

/**
 * Scans skill files before curated import or upstream auto-sync.
 * Rejects secret leaks, path traversal, missing SKILL.md, oversized files, and RCE patterns.
 */
export function scanSkillFiles(files: Record<string, string>): SkillScanReport {
  const findings: SkillScanFinding[] = [];
  const entries = Object.entries(files);

  if (!files["SKILL.md"] || !files["SKILL.md"].trim()) {
    findings.push({
      severity: "blocker",
      rule: "missing-skill-md",
      file: "SKILL.md",
      message: "SKILL.md is required and cannot be empty.",
    });
  }

  let totalBytes = 0;
  for (const [filePath, content] of entries) {
    const normalized = filePath.replace(/\\/g, "/");
    if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
      findings.push({
        severity: "blocker",
        rule: "path-traversal",
        file: filePath,
        message: "Unsafe file path containing '..' or leading '/'.",
      });
      continue;
    }

    const bytes = Buffer.byteLength(content, "utf8");
    totalBytes += bytes;
    if (bytes > MAX_SINGLE_FILE_BYTES) {
      findings.push({
        severity: "blocker",
        rule: "file-size-exceeded",
        file: filePath,
        message: `File exceeds ${MAX_SINGLE_FILE_BYTES / 1024} KB limit (${Math.ceil(bytes / 1024)} KB).`,
      });
    }

    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(content)) {
        findings.push({
          severity: "blocker",
          rule: pat.rule,
          file: filePath,
          message: pat.message,
        });
      }
    }

    for (const pat of DANGEROUS_PATTERNS) {
      if (pat.regex.test(content)) {
        findings.push({
          severity: pat.severity,
          rule: pat.rule,
          file: filePath,
          message: pat.message,
        });
      }
    }
  }

  if (totalBytes > MAX_TOTAL_BYTES) {
    findings.push({
      severity: "blocker",
      rule: "bundle-size-exceeded",
      file: ".",
      message: `Total bundle size (${Math.ceil(totalBytes / 1024)} KB) exceeds ${MAX_TOTAL_BYTES / 1024} KB limit.`,
    });
  }

  const blockerCount = findings.filter((f) => f.severity === "blocker").length;
  const warningCount = findings.filter((f) => f.severity === "warning").length;

  let riskLevel: SkillScanReport["riskLevel"] = "low";
  if (blockerCount > 0) riskLevel = "blocked";
  else if (warningCount >= 2) riskLevel = "high";
  else if (warningCount === 1) riskLevel = "medium";

  return {
    passed: blockerCount === 0,
    riskLevel,
    findings,
  };
}
