import { isProtectedPath } from './protected-paths.ts';

// The names of the files and folders inside a task's worktree that a wide grant never covers (governance.md "The width of a grant": "a
// secret inside the worktree is never covered by a wide grant"). ONE list, read by the two places that judge a path: the server's check of a
// grant (rights/grant-scope.ts, which reads the text of a call and, where it sees the worktree, the real path) and the permission hook of the
// worker (adapters/claude/permission.ts, which sees the worktree always and resolves links). A name added here is added for both.

/** Git internals, environment files, credential stores, keys and certificates, by file or folder name (one path segment). Case is not significant. */
export const SECRET_NAMES: readonly RegExp[] = [
  /^\.git$/iu, /^\.env(?:\..*)?$/iu, /^\.envrc$/iu, /^\.ssh$/iu, /^\.aws$/iu, /^\.azure$/iu, /^\.gnupg$/iu, /^\.kube$/iu, /^\.docker$/iu, /^\.config$/iu,
  /^[._]netrc$/iu, /^\.npmrc$/iu, /^\.yarnrc(?:\.yml)?$/iu, /^\.pypirc$/iu, /^\.git-credentials$/iu, /^\.gitconfig$/iu, /^\.htpasswd$/iu, /^auth\.json$/iu,
  /^\.?credentials?(?:\..*)?$/iu, /^\.?secrets?(?:\..*)?$/iu, /^id_(?:rsa|dsa|ecdsa|ed25519)/iu, /\.(?:pem|pfx|p12|key|kdbx|keystore|jks|ppk|tfstate)$/iu,
];

/** Configuration that runs code or steers a later run: a write into it is never wide (a read may be). Lower case, one path segment. */
export const WRITE_CONFIG_NAMES: ReadonlySet<string> = new Set(['.github', '.gitlab-ci.yml', '.husky', '.vscode', '.idea', '.devcontainer', '.gitattributes', '.gitmodules', '.pre-commit-config.yaml', 'lefthook.yml', '.lefthook.yml']);

/** Whether one path segment names a secret. */
export const isSecretName = (segment: string): boolean => SECRET_NAMES.some(name => name.test(segment));

/** Whether any segment of a path (relative to the worktree) names a secret. */
export const hasSecretName = (segments: readonly string[]): boolean => segments.some(isSecretName);

/** Whether a path (relative to the worktree) is configuration that runs code or steers a later run: lib/protected-paths.ts, and the folders of CI, hooks and editors. */
export const isWriteConfigPath = (segments: readonly string[]): boolean => isProtectedPath(segments.join('/')) || segments.some(segment => WRITE_CONFIG_NAMES.has(segment.toLowerCase()));
