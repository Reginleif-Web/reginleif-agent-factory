- the final large review before handing work over: one Opus reviewer (`model: "opus"`, `effort: "high"`), never a
  batch of scoped reviewers. When the user asks for Codex, the review has two stages instead: first a preliminary review
  on Codex `terra` high, repeated after fixes while it finds serious problems (High severity and above); then the final
  stage: one Opus reviewer (`model: "opus"`, `effort: "high"`) plus one parallel Codex `sol` high reviewer, never a
  batch of scoped reviewers; merge both reports into one picture. Opus runs only at the final stage, together with Sol.
