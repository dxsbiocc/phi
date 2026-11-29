# Official content source

Date: 2026-10-08
Updated: 2026-11-29 — unsigned `phi-site` HTTP registry API (`https://phi.omicsagent.cn/api/registry/`) supersedes the legacy Ed25519-signed GitHub `catalog-v1` release snapshot.

The requested primary domain-content source is the public
[phi-packages repository](https://github.com/dxsbiocc/phi-packages), served directly via the
`phi-site` HTTP Registry API (`https://phi.omicsagent.cn/api/registry/`). This supersedes the
earlier local-registry-first choice and the October 8 signed `catalog-v1` release snapshot.

- Catalogs load the fixed official source first, followed by user-imported directories.
  Official entries take precedence for duplicate package IDs. Existing installed,
  project, and user-authored content remains available.
- Browsing obtains `index.json`, connector manifest sidecars, and optional icons.
  Selected installation/update plans fetch their required immutable `.tar.gz` archives
  and verify exact byte sizes and SHA-256 checksums before staging and installation.
- Verified website metadata is activated atomically under
  `~/.phi/cache/registries/phi-packages-website/generations/<commit>-<index-sha256>/`.
  Verified caches remain usable offline; synchronization failures never fall back to
  domain content in `resources/` or stale GitHub release snapshots.
- Standalone skills, plugins and MCP packages install under
  `~/.phi/packages/<type>/<id>/<version>/`. Wrapper families install into
  `~/.phi/wrappers/tree/`, with ownership/provenance in `wrappers/tree.json`.
- Desktop packaging excludes domain connector/plugin/wrapper/skill sources. Core
  runtimes, palettes, system agents and `create-wrapper` remain in the application.
  Duplicate source trees have also been removed from Phi's `resources/`; the
  canonical source checkout is `phi-packages`. Core tests use isolated fixtures;
  `test:packages` and `check:package-content` validate that external checkout.
- Former bundled plugin installations without `.source.json` are recognized only
  after the plugin loader validates them. Malformed existing provenance remains rejected.

See [publishing instructions](https://github.com/dxsbiocc/phi-packages/blob/main/docs/publishing.md)
and the [package contract](../contracts/package.md).

Existing licensed Office installations are retained. Office is not distributed by the
public catalog. Cleanup preserves sessions, credentials, live databases/WAL, analysis
artifacts, custom resources, legacy wrappers still read by current tools, and environments
with historical references. Data migrations keep a private backup and record versioned
references for retained historical plugin environments.
