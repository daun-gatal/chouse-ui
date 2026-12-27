/**
 * The release the site announces — shown as the "New in X.Y" banner on the
 * landing page and the docs home, and used for the title of the What's new
 * page (`whats-new.md`).
 *
 * Update it in the same PR as the first `minor` or `major` changelog fragment
 * of a new version, together with whats-new.md. `bun scripts/gen-reference.ts
 * --check` (CI) fails while `version` is behind the version the unreleased
 * fragments will produce. See .rules/RELEASE_NOTES.md.
 */

export type ReleaseKind = "major" | "minor";

export interface ReleaseHighlight {
  label: string;
  /** A docs page path, such as /docs/mcp/; the docs build checks it resolves. */
  href: string;
}

export interface Release {
  /** `major.minor`, e.g. "3.14". */
  version: string;
  kind: ReleaseKind;
  /** One line: what the release is about. */
  summary: string;
  /** Three to five links to the biggest additions. */
  highlights: ReleaseHighlight[];
}

export const RELEASE: Release = {
  version: "3.19",
  kind: "minor",
  summary: "Parts pressure, Mutations and Fleet now say why and what to do, and a ClickHouse login that can only read can be a connection.",
  highlights: [
    { label: "Parts pressure, corrected and explained", href: "/docs/monitoring-metrics/#parts-pressure" },
    { label: "Stuck mutations, grouped", href: "/docs/monitoring-cluster-activity/#mutations-stuck-behind-one-part" },
    { label: "Needs attention on Fleet", href: "/docs/fleet/#needs-attention" },
    { label: "A login that can only read", href: "/docs/connections/#a-login-that-can-only-read" },
    { label: "Download the whole result", href: "/docs/explorer-export/" },
  ],
};

export const WHATS_NEW_PATH = "/docs/whats-new/";
