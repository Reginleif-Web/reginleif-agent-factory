// The widths of a grant of the chief engineer (governance.md "The width of a grant"): the answer of the engineer names one, the grant row
// stores the one the code confirmed, and the API shows it. What each width covers is code, in rights/grant-scope.ts.
export const GRANT_SCOPES = ["exact", "command", "tool"] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];
