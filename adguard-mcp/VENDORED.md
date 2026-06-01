# ⚠️ Vendored third-party code — not my work

This directory is **not** part of the Lucy codebase I wrote. It's an
AdGuard Home MCP server originally authored by **Solomon Neas**
(`@solomonneas/adguard-mcp`), vendored here and trimmed down to read-only tools
plus `add_user_rule` (the network-bypass tools were removed for safety).

It's included so the AdGuard integration that `lucy-leash` builds on is
reproducible from this one repo. It keeps its own MIT license — see
[`LICENSE`](LICENSE).

My own work lives in `../lucy-gmail`, `../lucy-scheduler`, `../lucy-leash`, and
`../leash-watcher`. See the [top-level README](../README.md).
