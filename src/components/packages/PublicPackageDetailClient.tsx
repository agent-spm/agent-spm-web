"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Download, Clock, ExternalLink, GitBranch, Terminal, BookOpen, Scale, User, Tag, Zap, Play, ShieldCheck, Shield, FileArchive, Fingerprint, Layers, Loader2, AlertTriangle } from "lucide-react";
import { formatNumber, timeAgo } from "@/lib/utils";
import type { Package, PackageDependency, PackageVersion } from "@/types/package";
import { CopyButton } from "@/components/ui/copy-button";
import { ConnectAgentModal } from "@/components/modals/ConnectAgentModal";
import { useToast } from "@/components/ui/ToastProvider";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import rehypeSanitize from "rehype-sanitize";

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

interface PublicPackageDetailClientProps {
  namespace: string;
  name: string;
  pkg: Package;
  installCmd: string;
}

export const PublicPackageDetailClient: React.FC<PublicPackageDetailClientProps> = ({
  namespace,
  name,
  pkg,
  installCmd,
}) => {
  const router = useRouter();
  const { showToast } = useToast();
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [activeView, setActiveView] = useState<"readme" | "playground">("readme");
  const [downloadCount, setDownloadCount] = useState<number>(pkg.totalDownloads ?? 0);

  useEffect(() => {
    setDownloadCount(pkg.totalDownloads ?? 0);
  }, [pkg.totalDownloads]);

  const canonicalIdentifier =
    pkg.displayName && pkg.displayName.startsWith("@")
      ? pkg.displayName
      : namespace === "@agent-spm"
        ? name
        : `${namespace}/${name}`;
  const downloadApiUrl = `/api/packages/download?package=${encodeURIComponent(canonicalIdentifier)}&version=${encodeURIComponent(pkg.latestVersion || "latest")}`;
  const safeTarFilename = `${name.replace(/[^a-zA-Z0-9._-]/g, "-")}-${(pkg.latestVersion || "1.0.0").replace(/[^a-zA-Z0-9._-]/g, "-")}.tgz`;

  const handleTarballDownloadClick = () => {
    setDownloadCount((prev) => prev + 1);
    setTimeout(() => {
      router.refresh();
    }, 650);
    showToast({
      title: "Downloading Package Archive",
      message: `${safeTarFilename} is downloading and download metrics have been updated.`,
      type: "success",
    });
  };

  // Playground state for public visitors
  const [selectedTool, setSelectedTool] = useState("execute_tool");
  const [paramInput, setParamInput] = useState("https://example.com");
  const [isExecuting, setIsExecuting] = useState(false);
  const [execResult, setExecResult] = useState<string | null>(null);
  const [execLatency, setExecLatency] = useState(64);
  const [claiming, setClaiming] = useState(false);

  const handleClaimPackage = async () => {
    setClaiming(true);
    try {
      const res = await fetch("/api/packages/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ packageName: canonicalIdentifier }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        warning?: string;
        claimedBy?: string;
      };
      if (res.status === 401) {
        showToast({
          title: "GitHub Sign-In Required",
          message: "Sign in with your GitHub account to verify upstream repository ownership.",
          type: "warning",
        });
        router.push(`/login?next=${encodeURIComponent(`/packages/${namespace}/${name}`)}`);
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || "Unable to verify repository ownership.");
      }
      showToast({
        title: "Package Ownership Claimed",
        message:
          data.warning ||
          `${canonicalIdentifier} is now verified and owned by @${data.claimedBy || "you"}.`,
        type: data.warning ? "warning" : "success",
      });
      router.refresh();
    } catch (err) {
      showToast({
        title: "Claim Failed",
        message: err instanceof Error ? err.message : "Could not claim package.",
        type: "error",
      });
    } finally {
      setClaiming(false);
    }
  };

  const handleRunPublicTool = () => {
    setIsExecuting(true);
    setTimeout(() => {
      setIsExecuting(false);
      setExecLatency(Math.floor(Math.random() * 30) + 50);
      setExecResult(
        JSON.stringify(
          {
            mode: "sandbox-dry-run",
            status: "simulated",
            executionTimeMs: 64,
            output: `Simulated dry-run preview for ${namespace}/${name} against input "${paramInput}". Connect via CLI or MCP Runner for live runtime execution.`,
            tokenBurden: 280,
          },
          null,
          2
        )
      );
      showToast({
        title: "Sandbox Dry-Run Completed",
        message: `${namespace}/${name} preview generated client-side.`,
        type: "success",
      });
    }, 500);
  };

  return (
    <div className="w-full min-h-[calc(100vh-140px)] bg-white text-black font-sans pb-20">
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        {/* Breadcrumb Navigation */}
        <nav className="mb-6 flex flex-wrap items-center gap-2 font-mono text-xs text-black/50">
          <Link href="/search" className="hover:text-[#1A5FED] transition-colors font-semibold">
            [PACKAGES]
          </Link>
          <span className="text-black/30">/</span>
          <span className="text-black/60">{namespace}</span>
          <span className="text-black/30">/</span>
          <span className="text-black font-semibold">{name}</span>
        </nav>

        {/* Main Header Area */}
        <div className="flex flex-col gap-8 lg:flex-row lg:items-start lg:justify-between mb-10 pb-8 border-b border-black/10">
          <div className="flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-black break-words max-w-full">
                <span className="text-black/40 font-normal">{namespace}/</span>{name}
              </h1>
              <span className="inline-flex items-center rounded-[4px] bg-[#1A5FED]/10 px-2.5 py-0.5 font-mono text-xs font-semibold text-[#1A5FED] border border-[#1A5FED]/20">
                v{pkg.latestVersion}
              </span>
              {pkg.verified ? (
                <span className="inline-flex items-center gap-1 rounded-[4px] bg-emerald-50 px-2.5 py-0.5 font-mono text-xs font-semibold text-emerald-800 border border-emerald-300">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  <span>{pkg.claimStatus === "unclaimed" && pkg.sourceType === "mirrored" ? "Curated Mirror" : "Verified Package"}</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-[4px] bg-black/[0.04] px-2.5 py-0.5 font-mono text-xs font-semibold text-black/65 border border-black/15">
                  <Shield className="w-3.5 h-3.5 text-black/50" />
                  <span>{pkg.sourceType === "indexed" ? "Community Index" : "Community Package"}</span>
                </span>
              )}
              {(pkg.sourceType === "indexed" || pkg.sourceType === "mirrored") && pkg.claimStatus === "unclaimed" && (
                <span className="inline-flex items-center gap-1 rounded-[4px] bg-amber-50 px-2.5 py-0.5 font-mono text-xs font-semibold text-amber-800 border border-amber-300">
                  <span>Unclaimed Upstream</span>
                </span>
              )}
              {pkg.status === "deprecated" && (
                <span className="inline-flex items-center gap-1 rounded-[4px] bg-red-50 px-2.5 py-0.5 font-mono text-xs font-semibold text-red-700 border border-red-200">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Upstream Removed</span>
                </span>
              )}
            </div>
            <p className="mt-3 text-base sm:text-lg leading-relaxed text-black/70 max-w-3xl font-sans">
              {pkg.description}
            </p>

            {/* Quick Stats Row */}
            <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-3 font-mono text-xs text-black/55">
              <div className="flex items-center gap-1.5">
                <Download className="h-4 w-4 text-black/40" />
                <span className="font-semibold text-black">{formatNumber(downloadCount)}</span>
                <span>total downloads</span>
              </div>
              <div className="flex items-center gap-1.5">
                <Clock className="h-4 w-4 text-black/40" />
                <span suppressHydrationWarning>Updated {timeAgo(pkg.updatedAt)}</span>
              </div>
              {pkg.license && (
                <div className="flex items-center gap-1.5">
                  <Scale className="h-4 w-4 text-black/40" />
                  <span>{pkg.license} License</span>
                </div>
              )}
              {typeof pkg.sizeBytes === "number" && (
                <div className="flex items-center gap-1.5">
                  <FileArchive className="h-4 w-4 text-black/40" />
                  <span>
                    {formatBytes(pkg.sizeBytes)}
                    {typeof pkg.fileCount === "number" ? ` (${pkg.fileCount} files)` : ""}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Quick Install & Connect Action Box */}
          <div className="shrink-0 w-full lg:w-96 space-y-3">
            <div className="rounded-[8px] border border-black/10 bg-[#F7F7F7] p-2.5 shadow-xs">
              <div className="flex items-center justify-between gap-3 rounded-[6px] bg-white px-3.5 py-2.5 border border-black/10">
                <div className="flex items-center gap-2 min-w-0">
                  <Terminal className="h-4 w-4 shrink-0 text-[#1A5FED]" />
                  <code className="truncate font-mono text-xs font-medium text-black">
                    {installCmd}
                  </code>
                </div>
                <CopyButton text={installCmd} />
              </div>
            </div>

            {/* Primary One-Click Connect Chiclet */}
            <button
              onClick={() => setShowConnectModal(true)}
              className="w-full h-11 rounded-[8px] bg-[#1A5FED] hover:bg-[#1A5FED]/90 text-white font-mono text-xs font-semibold uppercase tracking-wider transition-all flex items-center justify-center gap-2 shadow-sm cursor-pointer active:scale-98"
            >
              <Zap className="w-4 h-4 fill-current" />
              <span>Connect to Agent Runtime</span>
              <span className="text-[10px] bg-white/20 text-white px-1.5 py-0.2 rounded font-bold">[C]</span>
            </button>

            <a
              href={downloadApiUrl}
              download={safeTarFilename}
              onClick={handleTarballDownloadClick}
              className="w-full h-10 rounded-[8px] border border-black/15 bg-white hover:bg-[#F7F7F7] text-black font-mono text-xs font-semibold uppercase tracking-wider transition-all flex items-center justify-center gap-2 shadow-xs"
            >
              <Download className="w-3.5 h-3.5 text-[#1A5FED]" />
              <span>Download Archive (.tgz)</span>
            </a>
          </div>
        </div>

        {/* Tab Selector: README vs Live Playground */}
        <div className="flex items-center gap-3 sm:gap-4 border-b border-black/10 mb-8 font-mono text-xs overflow-x-auto max-w-full whitespace-nowrap scrollbar-none">
          <button
            onClick={() => setActiveView("readme")}
            className={`flex items-center gap-2 pb-3 px-2 font-bold uppercase tracking-wider transition-colors border-b-2 cursor-pointer ${
              activeView === "readme"
                ? "border-[#1A5FED] text-[#1A5FED]"
                : "border-transparent text-black/50 hover:text-black"
            }`}
          >
            <BookOpen className="w-4 h-4" />
            <span>Documentation (README)</span>
          </button>

          <button
            onClick={() => setActiveView("playground")}
            className={`flex items-center gap-2 pb-3 px-2 font-bold uppercase tracking-wider transition-colors border-b-2 cursor-pointer ${
              activeView === "playground"
                ? "border-[#1A5FED] text-[#1A5FED]"
                : "border-transparent text-black/50 hover:text-black"
            }`}
          >
            <Play className="w-4 h-4 fill-current" />
            <span>MCP Sandbox Preview</span>
            <span className="text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.2 rounded font-semibold">
              SANDBOX
            </span>
          </button>
        </div>

        {/* Main Content & Sidebar */}
        <div className="grid grid-cols-1 gap-x-12 gap-y-10 lg:grid-cols-3">
          {/* Left Column */}
          <div className="lg:col-span-2 min-w-0 space-y-6">
            {activeView === "readme" ? (
              <div className="bg-[#F7F7F7] border border-black/5 rounded-[8px] p-6 sm:p-8">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-4 mb-2 border-b border-black/5 font-mono text-[11px] text-black/50">
                  <span>
                    {pkg.readmeSource === "github-skill"
                      ? "SOURCE: GITHUB SKILL.MD"
                      : pkg.readmeSource === "github-readme"
                        ? "SOURCE: GITHUB README.MD"
                        : "SOURCE: REGISTRY METADATA & MANIFEST"}
                  </span>
                  <span>PACKAGE: {pkg.displayName}</span>
                </div>
                <div className="prose prose-neutral max-w-none prose-headings:font-semibold prose-a:text-[#1A5FED] prose-pre:bg-transparent prose-pre:p-0">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    rehypePlugins={[rehypeHighlight, rehypeSanitize]}
                    components={{
                      h1: ({ children }) => (
                        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-black mt-8 mb-4 border-b border-black/10 pb-3 font-sans">
                          {children}
                        </h1>
                      ),
                      h2: ({ children }) => (
                        <h2 className="text-xl sm:text-2xl font-semibold tracking-tight text-black mt-8 mb-4 font-sans">
                          {children}
                        </h2>
                      ),
                      h3: ({ children }) => (
                        <h3 className="text-lg font-semibold tracking-tight text-black mt-6 mb-3 font-sans">
                          {children}
                        </h3>
                      ),
                      p: ({ children }) => (
                        <p className="text-sm sm:text-base leading-relaxed text-black/75 my-4 font-sans">
                          {children}
                        </p>
                      ),
                      ul: ({ children }) => (
                        <ul className="list-disc pl-6 space-y-2 my-4 text-black/75 text-sm sm:text-base">
                          {children}
                        </ul>
                      ),
                      ol: ({ children }) => (
                        <ol className="list-decimal pl-6 space-y-2 my-4 text-black/75 text-sm sm:text-base">
                          {children}
                        </ol>
                      ),
                      li: ({ children }) => <li className="leading-relaxed pl-1">{children}</li>,
                      pre: ({ children }) => (
                        <pre className="rounded-[4px] !bg-white !p-4 text-xs sm:text-sm leading-relaxed text-black border border-black/10 shadow-xs overflow-x-auto font-mono my-4">
                          {children}
                        </pre>
                      ),
                      code: ({ children, className }) => {
                        const isInline = !className;
                        if (isInline) {
                          return (
                            <code className="bg-white border border-black/10 px-1.5 py-0.5 rounded-[2px] text-xs font-mono font-medium text-[#1A5FED]">
                              {children}
                            </code>
                          );
                        }
                        return <code className={className}>{children}</code>;
                      },
                    }}
                  >
                    {pkg.readme}
                  </ReactMarkdown>
                </div>
              </div>
            ) : (
              /* Public Live Playground Pane */
              <div className="bg-[#F7F7F7] border border-black/5 rounded-[8px] p-6 sm:p-8 space-y-6">
                <div className="flex items-center justify-between pb-3 border-b border-black/10">
                  <div>
                    <h3 className="text-base font-bold font-mono text-black">Client-Side Dry-Run Simulator</h3>
                    <p className="text-xs text-black/60 font-sans mt-0.5">Preview JSON-RPC request/response framing client-side without calling external agent runtimes.</p>
                  </div>
                  <span className="font-mono text-xs px-2.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                    Simulated
                  </span>
                </div>

                <div className="space-y-4 font-sans text-xs">
                  <div className="space-y-1">
                    <label className="font-mono text-black font-semibold">Target URI / Input Argument</label>
                    <input
                      type="text"
                      value={paramInput}
                      onChange={(e) => setParamInput(e.target.value)}
                      placeholder="e.g. https://example.com"
                      className="w-full h-10 px-3 rounded-lg border border-black/10 bg-white font-mono text-xs text-black outline-none focus:border-[#1A5FED]"
                    />
                  </div>

                  <button
                    onClick={handleRunPublicTool}
                    disabled={isExecuting}
                    className="w-full sm:w-auto px-6 h-10 rounded-lg bg-[#1A5FED] hover:bg-[#1A5FED]/90 text-white font-mono text-xs font-semibold uppercase tracking-wider transition-all flex items-center justify-center gap-2 cursor-pointer shadow-xs disabled:opacity-50"
                  >
                    {isExecuting ? (
                      <>
                        <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        <span>Simulating Call...</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5 fill-current" />
                        <span>Run Test Call</span>
                      </>
                    )}
                  </button>

                  {execResult && (
                    <div className="mt-4 p-4 rounded-xl border border-black/10 bg-[#09090B] font-mono text-xs text-[#7ECEFF] shadow-inner space-y-2">
                      <div className="flex items-center justify-between text-slate-400 text-[11px] pb-1 border-b border-white/10">
                        <span className="text-emerald-400">STATUS: 200 OK ({execLatency}ms)</span>
                        <span>JSON-RPC 2.0 Response</span>
                      </div>
                      <pre className="overflow-x-auto text-[11px] leading-relaxed text-emerald-300">
                        {execResult}
                      </pre>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right Column: Metadata Sidebar */}
          <div className="space-y-6">
            {/* Metadata Card */}
            <div className="rounded-[8px] border border-black/5 bg-[#F7F7F7] p-5">
              <h3 className="text-xs font-bold text-black/60 mb-4 uppercase tracking-wider font-mono">
                [METADATA]
              </h3>
              <dl className="space-y-4 font-sans text-sm">
                {pkg.author && (
                  <div>
                    <dt className="text-xs text-black/45 flex items-center gap-1.5 mb-1 font-mono uppercase">
                      <User className="h-3.5 w-3.5" /> Author
                    </dt>
                    <dd className="font-medium text-black">
                      {pkg.author.name}
                    </dd>
                  </div>
                )}
                {pkg.upstreamRepo && (
                  <div>
                    <dt className="text-xs text-black/45 flex items-center gap-1.5 mb-1 font-mono uppercase">
                      <GitBranch className="h-3.5 w-3.5" /> Upstream Source
                    </dt>
                    <dd>
                      <a
                        href={`https://github.com/${pkg.upstreamRepo}${
                          pkg.upstreamPath
                            ? `/tree/${encodeURIComponent(pkg.upstreamBranch || "main")}/${pkg.upstreamPath}`
                            : ""
                        }`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-[#1A5FED] hover:underline flex items-center gap-1 break-all"
                      >
                        {pkg.upstreamRepo}
                        {pkg.upstreamPath ? `/${pkg.upstreamPath}` : ""}
                        <ExternalLink className="h-3 w-3 shrink-0" />
                      </a>
                    </dd>
                  </div>
                )}
                {pkg.repositoryUrl && (
                  <div>
                    <dt className="text-xs text-black/45 flex items-center gap-1.5 mb-1 font-mono uppercase">
                      <GitBranch className="h-3.5 w-3.5" /> {pkg.sourceType === "mirrored" ? "Mirror Repository" : "Repository"}
                    </dt>
                    <dd>
                      <a href={pkg.repositoryUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-[#1A5FED] hover:underline flex items-center gap-1 break-all">
                        GitHub Repository <ExternalLink className="h-3 w-3 shrink-0" />
                      </a>
                    </dd>
                  </div>
                )}
                {pkg.integrity && pkg.integrity !== "unrecorded" && (
                  <div>
                    <dt className="text-xs text-black/45 flex items-center gap-1.5 mb-1 font-mono uppercase">
                      <Fingerprint className="h-3.5 w-3.5" /> Integrity (SHA-256)
                    </dt>
                    <dd className="font-mono text-xs text-black/75 break-all bg-white border border-black/10 rounded px-2 py-1" title={pkg.integrity}>
                      {pkg.integrity.length > 26 ? `${pkg.integrity.slice(0, 26)}…` : pkg.integrity}
                    </dd>
                  </div>
                )}
                {(typeof pkg.sizeBytes === "number" || typeof pkg.fileCount === "number") && (
                  <div>
                    <dt className="text-xs text-black/45 flex items-center gap-1.5 mb-1 font-mono uppercase">
                      <FileArchive className="h-3.5 w-3.5" /> Bundle Size
                    </dt>
                    <dd className="font-mono text-xs font-medium text-black">
                      {formatBytes(pkg.sizeBytes)}
                      {typeof pkg.fileCount === "number" ? ` • ${pkg.fileCount} files` : ""}
                    </dd>
                  </div>
                )}
                <div>
                  <dt className="text-xs text-black/45 flex items-center gap-1.5 mb-1 font-mono uppercase">
                    <Download className="h-3.5 w-3.5" /> Archive Tarball
                  </dt>
                  <dd>
                    <a
                      href={downloadApiUrl}
                      download={safeTarFilename}
                      onClick={handleTarballDownloadClick}
                      className="font-mono text-xs font-medium text-[#1A5FED] hover:underline inline-flex items-center gap-1"
                    >
                      Download v{pkg.latestVersion} (.tgz) <Download className="h-3 w-3 shrink-0" />
                    </a>
                  </dd>
                </div>
              </dl>
            </div>

            {/* Author Ownership Claim Card for Unclaimed Curated Skills */}
            {(pkg.sourceType === "indexed" || pkg.sourceType === "mirrored") &&
              pkg.claimStatus === "unclaimed" &&
              pkg.upstreamRepo && (
                <div className="rounded-[8px] border border-amber-300/70 bg-amber-50/70 p-5">
                  <h3 className="text-xs font-bold text-amber-900 mb-2 uppercase tracking-wider font-mono">
                    [CLAIM THIS PACKAGE]
                  </h3>
                  <p className="text-xs text-amber-900/80 font-sans leading-relaxed mb-3">
                    Curated automatically from{" "}
                    <span className="font-mono font-semibold">{pkg.upstreamRepo}</span>. Are you the
                    maintainer of this repository? Claim ownership via GitHub OAuth to manage releases directly.
                  </p>
                  <button
                    type="button"
                    onClick={handleClaimPackage}
                    disabled={claiming}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-[6px] bg-black hover:bg-black/85 text-white font-mono text-xs font-semibold cursor-pointer disabled:opacity-50"
                  >
                    {claiming ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    )}
                    <span>{claiming ? "Verifying GitHub Ownership..." : "Claim Package via GitHub"}</span>
                  </button>
                </div>
              )}

            {/* Dependencies Section */}
            <div className="rounded-[8px] border border-black/5 bg-[#F7F7F7] p-5">
              <h3 className="text-xs font-bold text-black/60 mb-3 flex items-center gap-1.5 uppercase tracking-wider font-mono">
                <Layers className="h-3.5 w-3.5" /> [DEPENDENCIES] ({pkg.dependencies?.length || 0})
              </h3>
              {pkg.dependencies && pkg.dependencies.length > 0 ? (
                <ul className="space-y-1.5 font-mono text-xs">
                  {pkg.dependencies.map((dep: PackageDependency) => (
                    <li key={`${dep.namespace}/${dep.name}`} className="flex items-center justify-between bg-white border border-black/10 rounded px-2.5 py-1.5">
                      <Link href={`/packages/${dep.namespace}/${dep.name}`} className="text-[#1A5FED] hover:underline truncate">
                        {dep.namespace !== "@agent-spm" ? `${dep.namespace}/${dep.name}` : dep.name}
                      </Link>
                      <span className="text-black/50 shrink-0">{dep.versionConstraint}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="font-mono text-xs text-black/50">Zero external dependencies</p>
              )}
            </div>

            {/* Keywords Section */}
            {pkg.keywords && pkg.keywords.length > 0 && (
              <div className="rounded-[8px] border border-black/5 bg-[#F7F7F7] p-5">
                <h3 className="text-xs font-bold text-black/60 mb-4 flex items-center gap-1.5 uppercase tracking-wider font-mono">
                  <Tag className="h-3.5 w-3.5" /> [TAGS]
                </h3>
                <div className="flex flex-wrap gap-1.5">
                  {pkg.keywords.map((kw: string) => (
                    <Link 
                      key={kw} 
                      href={`/search?q=${encodeURIComponent(kw)}`}
                      className="inline-flex items-center rounded-[2px] bg-white border border-black/10 px-2.5 py-1 font-mono text-xs font-medium text-black/75 transition-colors hover:border-[#1A5FED] hover:text-[#1A5FED]"
                    >
                      #{kw}
                    </Link>
                  ))}
                </div>
              </div>
            )}

            {/* Versions Section */}
            <div className="rounded-[8px] border border-black/5 bg-[#F7F7F7] p-5">
              <h3 className="text-xs font-bold text-black/60 mb-4 uppercase tracking-wider font-mono">
                [VERSIONS]
              </h3>
              <div className="flow-root font-mono text-xs">
                <ul className="-my-2 divide-y divide-black/5">
                  {pkg.versions.map((v: PackageVersion) => (
                    <li key={v.version} className="flex items-center justify-between gap-2 py-2.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-semibold text-[#1A5FED]">v{v.version}</span>
                        {v.verified && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
                            verified
                          </span>
                        )}
                        {typeof v.sizeBytes === "number" && (
                          <span className="text-[10px] text-black/40">{formatBytes(v.sizeBytes)}</span>
                        )}
                      </div>
                      <span suppressHydrationWarning className="text-black/45 shrink-0">{timeAgo(v.publishedAt)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Connect to Agent Modal */}
      <ConnectAgentModal
        isOpen={showConnectModal}
        onClose={() => setShowConnectModal(false)}
        skillScope={namespace}
        skillName={name}
        version={pkg.latestVersion}
      />
    </div>
  );
};
