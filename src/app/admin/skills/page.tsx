"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import { useToast } from "@/components/ui/ToastProvider";
import {
  Search,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  ShieldOff,
  CheckCircle2,
  AlertTriangle,
  ScanLine,
  Loader2,
  X,
  TerminalSquare,
  Globe,
  Lock,
  GitFork,
  Plus,
} from "lucide-react";

interface AdminSkillRow {
  id: string;
  rawName: string;
  slug: string;
  version: string;
  publisher: string;
  publisherEmail: string;
  downloads: string;
  size: string;
  verified: boolean;
  visibility: string;
  status: string;
  sourceType?: string;
  claimStatus?: string;
  upstreamRepo?: string | null;
  upstreamPath?: string | null;
  license?: string;
  flags: string[];
  takedown: boolean;
}

interface InspectedRepoSkill {
  skillName: string;
  scopedName: string;
  upstreamPath: string;
  treeSha: string;
  version: string;
  description: string;
  isDeprecatedFolder: boolean;
  scan: {
    passed: boolean;
    riskLevel: string;
    findings: Array<{ severity: string; rule: string; file: string; message: string }>;
  };
}

interface InspectedRepoInfo {
  fullSlug: string;
  branch: string;
  license: string;
  licensePermissiveForMirror: boolean;
  recommendedMode: "mirrored" | "indexed";
  effectiveMode: "mirrored" | "indexed";
  downgradedReason: string | null;
  description: string;
  totalDiscovered?: number;
  truncated?: boolean;
}

export default function AdminSkillsRegistryPage() {
  const { showToast } = useToast();

  const [skills, setSkills] = useState<AdminSkillRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "review" | "quarantined" | "verified">("all");
  const [scanning, setScanning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Quarantine reason modal
  const [quarantineTarget, setQuarantineTarget] = useState<AdminSkillRow | null>(null);
  const [quarantineReason, setQuarantineReason] = useState(
    "Policy & security hold enforced by platform superadmin."
  );

  // Curated GitHub Hybrid Import & Upstream Sync state (Super-Admin only)
  const [showImportModal, setShowImportModal] = useState(false);
  const [repoInput, setRepoInput] = useState("");
  const [branchInput, setBranchInput] = useState("");
  const [importMode, setImportMode] = useState<"auto" | "mirrored" | "indexed">("auto");
  const [inspecting, setInspecting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<string | null>(null);
  const [syncingUpstream, setSyncingUpstream] = useState(false);
  const [inspectedRepo, setInspectedRepo] = useState<InspectedRepoInfo | null>(null);
  const [inspectedSkills, setInspectedSkills] = useState<InspectedRepoSkill[]>([]);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [importError, setImportError] = useState<string | null>(null);

  const loadSkills = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/skills", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to load skills registry.");
      }
      setSkills(Array.isArray(data.skills) ? data.skills : []);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load skills registry.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSkills();
  }, [loadSkills]);

  const filteredSkills = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return skills.filter((s) => {
      if (filterMode === "review") {
        const needsReview = !s.verified || s.flags.includes("Flagged") || s.takedown;
        if (!needsReview) return false;
      } else if (filterMode === "quarantined") {
        if (!s.takedown) return false;
      } else if (filterMode === "verified") {
        if (!s.verified || s.takedown) return false;
      }

      if (!q) return true;
      return (
        s.slug.toLowerCase().includes(q) ||
        s.rawName.toLowerCase().includes(q) ||
        s.publisher.toLowerCase().includes(q) ||
        s.publisherEmail.toLowerCase().includes(q)
      );
    });
  }, [skills, searchQuery, filterMode]);

  const reviewQueueCount = useMemo(
    () => skills.filter((s) => !s.verified || s.flags.includes("Flagged") || s.takedown).length,
    [skills]
  );

  const quarantinedCount = useMemo(
    () => skills.filter((s) => s.takedown).length,
    [skills]
  );

  const handleRunAstScan = async () => {
    setScanning(true);
    try {
      const res = await fetch("/api/admin/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "run_ast_scan" }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "AST scan failed.");
      }
      showToast({
        title: "Registry Security Scan Complete",
        message: `Scanned ${data.totalScanned} package(s); ${data.securityBlockers || 0} security blocker(s) and ${data.flagged} review item(s).`,
        type: data.flagged > 0 ? "warning" : "success",
      });
      await loadSkills();
    } catch (err: unknown) {
      showToast({
        title: "AST Scan Failed",
        message: err instanceof Error ? err.message : "Could not run security scan.",
        type: "error",
      });
    } finally {
      setScanning(false);
    }
  };

  const handleInspectRepo = async () => {
    setInspecting(true);
    setImportError(null);
    setInspectedRepo(null);
    setInspectedSkills([]);
    try {
      const res = await fetch("/api/admin/skills/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "inspect",
          repoInput,
          branch: branchInput.trim() || undefined,
          mode: importMode,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to inspect repository.");
      }
      setInspectedRepo(data.repo);
      const list = Array.isArray(data.skills) ? (data.skills as InspectedRepoSkill[]) : [];
      setInspectedSkills(list);
      setSelectedPaths(
        new Set(
          list
            .filter((s) => s.scan.passed && !s.isDeprecatedFolder)
            .map((s) => s.upstreamPath)
        )
      );
    } catch (err: unknown) {
      setImportError(err instanceof Error ? err.message : "Inspection failed.");
    } finally {
      setInspecting(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!inspectedRepo || selectedPaths.size === 0) return;
    setImporting(true);
    setImportError(null);

    const IMPORT_BATCH_SIZE = 5;
    const allSelected = Array.from(selectedPaths);
    const totalBatches = Math.ceil(allSelected.length / IMPORT_BATCH_SIZE);

    const totals = { published: 0, skipped: 0, blocked: 0, failed: 0 };
    const failedNotes: string[] = [];

    try {
      for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
        const chunk = allSelected.slice(
          batchIdx * IMPORT_BATCH_SIZE,
          (batchIdx + 1) * IMPORT_BATCH_SIZE
        );
        setImportProgress(
          `Batch ${batchIdx + 1}/${totalBatches} (${Math.min(
            (batchIdx + 1) * IMPORT_BATCH_SIZE,
            allSelected.length
          )}/${allSelected.length})`
        );

        const res = await fetch("/api/admin/skills/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "import",
            repoInput,
            branch: branchInput.trim() || inspectedRepo.branch,
            mode: importMode,
            selectedPaths: chunk,
          }),
        });
        const data = await res.json();
        if (!res.ok && !data.summary) {
          throw new Error(data.error || `Import batch ${batchIdx + 1} failed.`);
        }
        const s = data.summary || { published: 0, skipped: 0, blocked: 0, failed: 0 };
        totals.published += Number(s.published || 0);
        totals.skipped += Number(s.skipped || 0);
        totals.blocked += Number(s.blocked || 0);
        totals.failed += Number(s.failed || 0);

        if (Array.isArray(data.results)) {
          for (const r of data.results as Array<{
            outcome?: string;
            scopedName: string;
            error?: string;
            reason?: string;
          }>) {
            if (r.outcome === "failed" || r.outcome === "blocked_security") {
              failedNotes.push(`${r.scopedName}: ${r.error || r.reason || "blocked/failed"}`);
            }
          }
        }
      }

      showToast({
        title: "Curated Import Complete",
        message: `${totals.published} published, ${totals.skipped} skipped, ${totals.blocked} security blocked, ${totals.failed} failed.`,
        type: totals.failed > 0 || totals.blocked > 0 ? "warning" : "success",
      });

      if (totals.published > 0 && failedNotes.length === 0) {
        setShowImportModal(false);
        setRepoInput("");
        setBranchInput("");
        setInspectedRepo(null);
        setInspectedSkills([]);
        await loadSkills();
      } else if (totals.published > 0) {
        await loadSkills();
        setImportError(failedNotes.join(" | "));
      } else {
        setImportError(failedNotes.join(" | ") || "No skills were published.");
      }
    } catch (err: unknown) {
      setImportError(err instanceof Error ? err.message : "Import failed.");
    } finally {
      setImportProgress(null);
      setImporting(false);
    }
  };

  const handleSyncUpstream = async () => {
    setSyncingUpstream(true);
    try {
      const res = await fetch("/api/admin/skills/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Upstream sync failed.");
      }
      const reports = Array.isArray(data.reports) ? data.reports : [];
      const updated = reports.reduce((acc: number, r: { updated?: number }) => acc + (r.updated || 0), 0);
      const unchanged = reports.reduce((acc: number, r: { unchanged?: number }) => acc + (r.unchanged || 0), 0);
      const deprecated = reports.reduce((acc: number, r: { deprecated?: number }) => acc + (r.deprecated || 0), 0);
      showToast({
        title: "Upstream Sync Finished",
        message: `Checked ${data.reposChecked || 0} repos: ${updated} updated, ${unchanged} unchanged, ${deprecated} deprecated.`,
        type: "success",
      });
      await loadSkills();
    } catch (err: unknown) {
      showToast({
        title: "Upstream Sync Failed",
        message: err instanceof Error ? err.message : "Could not sync upstream repositories.",
        type: "error",
      });
    } finally {
      setSyncingUpstream(false);
    }
  };

  const handleToggleVerify = async (skill: AdminSkillRow) => {
    setBusyId(skill.id);
    try {
      const nextVerified = !skill.verified;
      const res = await fetch("/api/admin/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "toggle_verified",
          packageId: skill.id,
          verified: nextVerified,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Verification update failed.");
      }
      showToast({
        title: nextVerified ? "Package Verified" : "Verification Removed",
        message: `${skill.slug} trust badge updated.`,
        type: "success",
      });
      await loadSkills();
    } catch (err: unknown) {
      showToast({
        title: "Update Failed",
        message: err instanceof Error ? err.message : "Could not update package trust state.",
        type: "error",
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleQuarantineOrRestore = async (
    skill: AdminSkillRow,
    mode: "quarantine" | "restore",
    reason?: string
  ) => {
    setBusyId(skill.id);
    try {
      const res = await fetch("/api/admin/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: mode,
          packageId: skill.id,
          reason,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Moderation update failed.");
      }
      showToast({
        title: mode === "quarantine" ? "Skill Quarantined" : "Skill Restored",
        message:
          mode === "quarantine"
            ? `${skill.slug} downloads and installs are now blocked.`
            : `${skill.slug} is restored to active published state.`,
        type: mode === "quarantine" ? "warning" : "success",
      });
      setQuarantineTarget(null);
      await loadSkills();
    } catch (err: unknown) {
      showToast({
        title: "Moderation Error",
        message: err instanceof Error ? err.message : "Could not update package status.",
        type: "error",
      });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* ── HEADER ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold font-sans text-black tracking-tight">
            Global Skills Registry Moderation
          </h1>
          <p className="font-mono text-xs text-black/55 mt-1">
            Audit packages, toggle cryptographic trust verification, and enforce immediate quarantine kill-switches
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              setImportError(null);
              setShowImportModal(true);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#1B5FED] hover:bg-[#1650cc] text-white font-mono text-xs font-semibold cursor-pointer shadow-sm"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Import GitHub Repo</span>
          </button>
          <button
            type="button"
            onClick={handleSyncUpstream}
            disabled={syncingUpstream}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-black/10 bg-white hover:bg-black/[0.03] text-black/80 font-mono text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            {syncingUpstream ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <GitFork className="w-3.5 h-3.5" />
            )}
            <span>Sync Upstream</span>
          </button>
          <button
            type="button"
            onClick={loadSkills}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-black/10 bg-white hover:bg-black/[0.03] text-black/75 font-mono text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={handleRunAstScan}
            disabled={scanning}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-black hover:bg-black/85 text-white font-mono text-xs font-semibold cursor-pointer disabled:opacity-50 shadow-sm"
          >
            {scanning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <ScanLine className="w-3.5 h-3.5" />
            )}
            <span>Run AST Scan</span>
          </button>
        </div>
      </div>

      {/* ── SEARCH & FILTER TABS ── */}
      <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-black/40 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by package @scope/name, publisher name, or email..."
            className="w-full pl-9 pr-3.5 py-2 rounded-lg border border-black/10 bg-white font-mono text-xs text-black placeholder:text-black/40 focus:outline-none focus:border-[#1B5FED]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs">
          {[
            { id: "all", label: `All (${skills.length})` },
            { id: "review", label: `Review Queue (${reviewQueueCount})` },
            { id: "verified", label: "Verified" },
            { id: "quarantined", label: `Quarantined (${quarantinedCount})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilterMode(tab.id as typeof filterMode)}
              className={`px-3 py-1.5 rounded-lg border cursor-pointer transition-colors font-semibold ${
                filterMode === tab.id
                  ? "bg-black text-white border-black"
                  : "bg-white text-black/65 border-black/10 hover:border-black/30"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-mono text-red-700 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* ── REGISTRY TABLE ── */}
      <div className="rounded-xl border border-black/10 bg-white shadow-sm overflow-x-auto">
        <table className="w-full text-left font-mono text-xs border-collapse">
          <thead>
            <tr className="border-b border-black/10 text-black/50 uppercase bg-black/[0.02]">
              <th className="py-3.5 px-4 font-semibold">Package</th>
              <th className="py-3.5 px-4 font-semibold">Publisher</th>
              <th className="py-3.5 px-4 font-semibold">Pulls / Size</th>
              <th className="py-3.5 px-4 font-semibold">Trust & Flags</th>
              <th className="py-3.5 px-4 text-right font-semibold">Moderation</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-black/5">
            {loading && skills.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-10 text-center text-black/45">
                  <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#1B5FED]" />
                  Loading registry manifests...
                </td>
              </tr>
            ) : filteredSkills.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-10 text-center text-black/45">
                  No skills match your active filter.
                </td>
              </tr>
            ) : (
              filteredSkills.map((skill) => (
                <tr
                  key={skill.id}
                  className={`transition-colors ${
                    skill.takedown ? "bg-red-50/40 hover:bg-red-50/70" : "hover:bg-[#1B5FED]/[0.03]"
                  }`}
                >
                  <td className="py-3.5 px-4">
                    <div className="flex items-center gap-1.5">
                      <TerminalSquare className="w-3.5 h-3.5 text-[#1B5FED]" />
                      <span className="font-bold text-black">{skill.slug}</span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-black/[0.05] text-black/65">
                        v{skill.version}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-black/45 mt-1">
                      {skill.visibility === "private" ? (
                        <Lock className="w-3 h-3" />
                      ) : (
                        <Globe className="w-3 h-3" />
                      )}
                      <span>{skill.visibility}</span>
                      <span>·</span>
                      <span className="uppercase">{skill.status}</span>
                      {skill.sourceType && skill.sourceType !== "native" && (
                        <>
                          <span>·</span>
                          <span className="px-1.5 py-0.2 rounded bg-blue-50 text-blue-700 border border-blue-200 uppercase font-semibold">
                            {skill.sourceType}
                          </span>
                          <span className="uppercase text-black/55">
                            ({skill.claimStatus || "unclaimed"})
                          </span>
                        </>
                      )}
                    </div>
                    {skill.upstreamRepo && (
                      <div className="text-[10px] text-black/45 mt-0.5 truncate max-w-[260px]">
                        upstream: {skill.upstreamRepo}
                        {skill.upstreamPath ? `/${skill.upstreamPath}` : ""}
                      </div>
                    )}
                  </td>

                  <td className="py-3.5 px-4">
                    <div className="font-sans font-semibold text-black/85 truncate max-w-[230px]">
                      {skill.publisher}
                    </div>
                  </td>

                  <td className="py-3.5 px-4">
                    <div className="font-bold text-black">{skill.downloads} pulls</div>
                    <div className="text-[10px] text-black/50">{skill.size}</div>
                  </td>

                  <td className="py-3.5 px-4">
                    <div className="flex flex-wrap gap-1.5">
                      {skill.verified ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                          <CheckCircle2 className="w-3 h-3" />
                          Verified
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                          <AlertTriangle className="w-3 h-3" />
                          Unverified
                        </span>
                      )}

                      {skill.takedown && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-red-100 text-red-800 border border-red-300">
                          <ShieldOff className="w-3 h-3" />
                          Quarantined
                        </span>
                      )}
                    </div>
                  </td>

                  <td className="py-3.5 px-4 text-right">
                    <div className="inline-flex items-center gap-2">
                      <button
                        type="button"
                        disabled={busyId === skill.id}
                        onClick={() => handleToggleVerify(skill)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border font-semibold text-[11px] cursor-pointer transition-colors disabled:opacity-50 ${
                          skill.verified
                            ? "border-black/15 bg-white text-black/75 hover:border-black/35"
                            : "border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                        }`}
                      >
                        <ShieldCheck className="w-3 h-3" />
                        <span>{skill.verified ? "Unverify" : "Verify"}</span>
                      </button>

                      {skill.takedown ? (
                        <button
                          type="button"
                          disabled={busyId === skill.id}
                          onClick={() => handleQuarantineOrRestore(skill, "restore")}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-[11px] cursor-pointer disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          <span>Restore</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busyId === skill.id}
                          onClick={() => setQuarantineTarget(skill)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white font-semibold text-[11px] cursor-pointer disabled:opacity-50"
                        >
                          <ShieldOff className="w-3 h-3" />
                          <span>Quarantine</span>
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* ── CURATED GITHUB IMPORT MODAL (SUPER-ADMIN ONLY) ── */}
      {showImportModal && (
        <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl border border-black/10 bg-white shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-black/10 bg-[#F7F7F7]">
              <div>
                <h2 className="font-sans font-bold text-base text-black">
                  Curated GitHub Import (Agent SPM Bot)
                </h2>
                <p className="font-mono text-[11px] text-black/55 mt-0.5">
                  Index or mirror third-party skill repositories without personal GitHub history
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowImportModal(false)}
                className="p-1.5 rounded-lg text-black/60 hover:bg-black/5 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block font-mono text-[11px] uppercase font-semibold text-black/60 mb-1">
                    GitHub Repository or Monorepo URL
                  </label>
                  <input
                    type="text"
                    value={repoInput}
                    onChange={(e) => setRepoInput(e.target.value)}
                    placeholder="mattpocock/skills or https://github.com/owner/repo"
                    className="w-full px-3 py-2 rounded-lg border border-black/15 font-mono text-xs text-black focus:outline-none focus:border-[#1B5FED]"
                  />
                </div>
                <div>
                  <label className="block font-mono text-[11px] uppercase font-semibold text-black/60 mb-1">
                    Branch (Optional)
                  </label>
                  <input
                    type="text"
                    value={branchInput}
                    onChange={(e) => setBranchInput(e.target.value)}
                    placeholder="default branch"
                    className="w-full px-3 py-2 rounded-lg border border-black/15 font-mono text-xs text-black focus:outline-none focus:border-[#1B5FED]"
                  />
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div className="flex-1">
                  <label className="block font-mono text-[11px] uppercase font-semibold text-black/60 mb-1">
                    Hybrid Publishing Mode
                  </label>
                  <select
                    value={importMode}
                    onChange={(e) => setImportMode(e.target.value as typeof importMode)}
                    className="w-full px-3 py-2 rounded-lg border border-black/15 font-mono text-xs text-black bg-white focus:outline-none focus:border-[#1B5FED]"
                  >
                    <option value="auto">Auto (Mirror MIT/Apache/BSD, Index otherwise)</option>
                    <option value="mirrored">Mirrored (Bot repo + GitHub Release .tgz)</option>
                    <option value="indexed">Indexed Only (Upstream link + deterministic bundle)</option>
                  </select>
                </div>

                <button
                  type="button"
                  onClick={handleInspectRepo}
                  disabled={inspecting || !repoInput.trim()}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-black hover:bg-black/85 text-white font-mono text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {inspecting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Search className="w-3.5 h-3.5" />
                  )}
                  <span>{inspecting ? "Inspecting..." : "Inspect Repo"}</span>
                </button>
              </div>

              {importError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 font-mono text-xs text-red-700">
                  {importError}
                </div>
              )}

              {inspectedRepo && (
                <div className="rounded-xl border border-black/10 bg-[#FAFAFA] p-3.5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                    <div>
                      <span className="font-bold text-black">{inspectedRepo.fullSlug}</span>
                      <span className="text-black/50">@{inspectedRepo.branch}</span>
                      <span className="ml-2 px-2 py-0.5 rounded bg-black/[0.06] text-black/75">
                        License: {inspectedRepo.license}
                      </span>
                    </div>
                    <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 font-semibold uppercase">
                      Mode: {inspectedRepo.effectiveMode}
                    </span>
                  </div>

                  {inspectedRepo.downgradedReason && (
                    <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 font-mono text-[11px] text-amber-800">
                      {inspectedRepo.downgradedReason}
                    </div>
                  )}

                  {inspectedRepo.truncated && (
                    <div className="rounded-md bg-blue-50 border border-blue-200 px-3 py-2 font-mono text-[11px] text-blue-800">
                      Showing first {inspectedSkills.length} of {inspectedRepo.totalDiscovered} discovered SKILL.md manifests. Use a subfolder URL (`/tree/branch/subdir`) to target more.
                    </div>
                  )}

                  <div className="flex items-center justify-between font-mono text-[11px] text-black/60">
                    <span>{inspectedSkills.length} skill(s) discovered</span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedPaths(
                            new Set(inspectedSkills.filter((s) => s.scan.passed).map((s) => s.upstreamPath))
                          )
                        }
                        className="text-[#1B5FED] hover:underline cursor-pointer"
                      >
                        Select all clean
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedPaths(new Set())}
                        className="text-black/55 hover:underline cursor-pointer"
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  <div className="divide-y divide-black/10 border border-black/10 rounded-lg bg-white max-h-60 overflow-y-auto">
                    {inspectedSkills.map((s) => {
                      const checked = selectedPaths.has(s.upstreamPath);
                      return (
                        <label
                          key={s.upstreamPath || s.scopedName}
                          className="flex items-start gap-3 p-3 cursor-pointer hover:bg-black/[0.02]"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!s.scan.passed}
                            onChange={() => {
                              const next = new Set(selectedPaths);
                              if (checked) next.delete(s.upstreamPath);
                              else next.add(s.upstreamPath);
                              setSelectedPaths(next);
                            }}
                            className="mt-0.5"
                          />
                          <div className="min-w-0 flex-1 font-mono text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-bold text-black">{s.scopedName}</span>
                              <span className="text-black/45">v{s.version}</span>
                              {s.upstreamPath && (
                                <span className="text-[10px] text-black/50">
                                  ({s.upstreamPath})
                                </span>
                              )}
                              {!s.scan.passed ? (
                                <span className="px-1.5 py-0.5 rounded text-[10px] bg-red-100 text-red-700 font-bold">
                                  BLOCKED
                                </span>
                              ) : s.scan.findings.length > 0 ? (
                                <span className="px-1.5 py-0.5 rounded text-[10px] bg-amber-100 text-amber-800 font-bold">
                                  WARNING
                                </span>
                              ) : (
                                <span className="px-1.5 py-0.5 rounded text-[10px] bg-emerald-100 text-emerald-700 font-bold">
                                  CLEAN
                                </span>
                              )}
                            </div>
                            <p className="font-sans text-xs text-black/65 mt-0.5 line-clamp-2">
                              {s.description}
                            </p>
                            {s.scan.findings.length > 0 && (
                              <div className="mt-1 text-[10px] text-red-700">
                                {s.scan.findings.map((f) => `${f.rule}: ${f.message}`).join(" • ")}
                              </div>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-t border-black/10 bg-[#F7F7F7]">
              <span className="font-mono text-[11px] text-black/55">
                {selectedPaths.size} skill(s) selected
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowImportModal(false)}
                  className="px-4 py-2 rounded-lg border border-black/15 font-mono text-xs font-semibold text-black/70 hover:bg-black/5 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmImport}
                  disabled={importing || !inspectedRepo || selectedPaths.size === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1B5FED] hover:bg-[#1650cc] text-white font-mono text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {importing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {importing
                      ? importProgress || "Publishing as Agent SPM Bot..."
                      : "Import Selected Skills"}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── QUARANTINE CONFIRMATION MODAL ── */}
      {quarantineTarget && (
        <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-black/10 bg-white shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-black/10 bg-red-50">
              <div>
                <h2 className="font-sans font-bold text-base text-red-900">
                  Quarantine Kill-Switch
                </h2>
                <p className="font-mono text-[11px] text-red-700 mt-0.5">
                  {quarantineTarget.slug}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setQuarantineTarget(null)}
                className="p-1.5 rounded-lg text-red-700 hover:bg-red-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="font-sans text-xs text-black/75 leading-relaxed">
                Quarantining blocks <code className="font-mono font-semibold">/api/packages/download</code> requests and hides the package from public registry listings immediately.
              </p>

              <div>
                <label className="block font-mono text-[11px] uppercase font-semibold text-black/60 mb-1.5">
                  Audit Reason
                </label>
                <textarea
                  rows={3}
                  value={quarantineReason}
                  onChange={(e) => setQuarantineReason(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-black/15 font-mono text-xs text-black focus:outline-none focus:border-red-500"
                />
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-black/10">
                <button
                  type="button"
                  onClick={() => setQuarantineTarget(null)}
                  className="px-4 py-2 rounded-lg border border-black/15 font-mono text-xs font-semibold text-black/70 hover:bg-black/5 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busyId === quarantineTarget.id}
                  onClick={() =>
                    handleQuarantineOrRestore(quarantineTarget, "quarantine", quarantineReason)
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white font-mono text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {busyId === quarantineTarget.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ShieldOff className="w-3.5 h-3.5" />
                  )}
                  <span>Confirm Quarantine</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
