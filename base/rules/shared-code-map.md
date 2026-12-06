# Code map

To find where something is defined, who uses it, or what changed, run `raf map` first and read only the ranges it names:
`raf map find <text>`, `file <path>`, `symbol <name>`, `callers <name>`, `history <path or path:name>`, `related <path>`.
Fall back to search tools when the map says a language has no grammar, or when an edge is marked as by name only (it may
include namesakes).
