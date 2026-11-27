-- ============================================================================
-- Agent SPM Web — Curated Hybrid Registry (Upstream Indexing + Bot Mirroring)
-- Idempotent migration for project pbcnraifbapghtcavwqs
-- ============================================================================

-- Ensure prerequisite columns from 20261126 exist if run standalone
ALTER TABLE public.packages
  ADD COLUMN IF NOT EXISTS org_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'published',
  ADD COLUMN IF NOT EXISTS quarantine_reason text;

-- 1. Upstream provenance, hybrid mode, claim state & license columns
ALTER TABLE public.packages
  ADD COLUMN IF NOT EXISTS source_type text NOT NULL DEFAULT 'native',
  ADD COLUMN IF NOT EXISTS claim_status text NOT NULL DEFAULT 'claimed',
  ADD COLUMN IF NOT EXISTS upstream_repo text,
  ADD COLUMN IF NOT EXISTS upstream_branch text DEFAULT 'main',
  ADD COLUMN IF NOT EXISTS upstream_path text,
  ADD COLUMN IF NOT EXISTS upstream_commit text,
  ADD COLUMN IF NOT EXISTS upstream_tree_sha text,
  ADD COLUMN IF NOT EXISTS upstream_etag text,
  ADD COLUMN IF NOT EXISTS license text NOT NULL DEFAULT 'MIT',
  ADD COLUMN IF NOT EXISTS author_handle text,
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'packages_source_type_check'
  ) THEN
    ALTER TABLE public.packages
      ADD CONSTRAINT packages_source_type_check
      CHECK (source_type IN ('native', 'indexed', 'mirrored'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'packages_claim_status_check'
  ) THEN
    ALTER TABLE public.packages
      ADD CONSTRAINT packages_claim_status_check
      CHECK (claim_status IN ('claimed', 'unclaimed'));
  END IF;
END $$;

-- 2. Deduplication & sync lookup indexes
CREATE UNIQUE INDEX IF NOT EXISTS idx_packages_upstream_unique
  ON public.packages (lower(upstream_repo), COALESCE(upstream_path, ''))
  WHERE upstream_repo IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_packages_source_claim_status
  ON public.packages (source_type, claim_status, status);

CREATE INDEX IF NOT EXISTS idx_packages_upstream_repo
  ON public.packages (lower(upstream_repo))
  WHERE upstream_repo IS NOT NULL;
