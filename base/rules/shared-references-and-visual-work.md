# References and visual work

- A reference the user gives (a picture, a mock-up, a sample sound or text) is the target, never material. Never build
  the result from its pixels or content: no upscale, crop, trace, img2img or re-texture of the reference, unless the
  user asked for exactly that. A check of such work also compares the result with the reference and fails when the
  result is the reference or derived from it; similarity to the reference alone is never the acceptance criterion.
- Visual and audible work is accepted by the user's eye, not by my metrics or a subagent's report. Show the first cheap
  draft (a sketch, a rough render, a few seconds) before any long round, and show the image itself, not a description.
  No new round on a direction the user has not seen.
- A model that must follow drawings or a real object is built parametrically from a table of dimensions, never
  sculpted by eye. Each size in the table names its source; a size that sources disagree on needs a second
  independent source. The check renders orthographic views at the drawing's scale, overlays them on the drawing and
  reports the deviation per feature in millimetres. An agent's "looks right" is not a check, and neither is a
  comparison with a photo of a different part or variant.
- Two user instructions that contradict each other ("the mock-up is only an example" and "match the mock-up") are one
  question to the user, asked before work goes on, whatever another rule says about asking less.
