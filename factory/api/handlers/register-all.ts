import type { Repo } from '../../db/repo/index.ts';
import { denialAuditSink } from '../denial-audit.ts';
import type { createApiServer } from '../server.ts';
import { registerArtifactHandlers } from './artifacts.ts';
import { registerBlockAnswerHandlers } from './block-answers.ts';
import { registerClientHandlers } from './client.ts';
import { registerAdminHandlers } from './index.ts';
import { registerTasks } from './tasks.ts';
import { registerHistoryHandlers } from './history.ts';
import { registerRegistryHandlers } from './registry.ts';
import { registerRightsHandlers } from './rights.ts';
import { registerRunBriefHandler, registerRunRegistryTokenHandler } from './run-brief.ts';
import { registerRelayHandlers } from '../../telegram/relay-role.ts';
import type { Embedder } from '../../registry/search.ts';
import type { CallKey } from '../../rights/call-key.ts';

type Options = {
  // The key of the digest of a rights call (rights/call-key.ts): required, so no server starts without it.
  callKey: CallKey;
  now?: () => Date;
  queueGatewayEnabled?: boolean;
  contractVersion?: number;
  client?: Parameters<typeof registerClientHandlers>[2];
  embed?: Embedder;
  erasureFile?: string;
};

// The single list of handler groups. Server startup calls this one function; a new group is added here and nowhere else.
export function registerAllHandlers(api: ReturnType<typeof createApiServer>, repo: Repo, options: Options): void {
  const { callKey, now, queueGatewayEnabled, contractVersion, client, embed, erasureFile } = options;
  api.useDenialAudit(denialAuditSink(repo));
  registerAdminHandlers(api, { repo, now, queueGatewayEnabled, contractVersion });
  registerTasks(api, repo, { clock: now, contractVersion });
  registerClientHandlers(api, repo, client);
  registerRegistryHandlers(api, repo, { now, embed });
  registerRightsHandlers(api, { repo, now, callKey });
  registerRunBriefHandler(api, { repo, contractVersion });
  registerRunRegistryTokenHandler(api, { repo, contractVersion, now });
  registerArtifactHandlers(api, { repo, contractVersion, now });
  registerBlockAnswerHandlers(api, { repo, now });
  registerHistoryHandlers(api, { repo, now, erasureFile });
  registerRelayHandlers(api, repo);
}
