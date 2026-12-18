import { z } from 'zod';
import * as R from './resources.ts';
import { taskDecisionResponseSchema } from './index.ts';

const u=z.string().uuid(), s=z.string(), i=z.number().int(), j=z.json(), b=z.boolean(), t=z.iso.datetime();
const row=z.strictObject;
export const AgentCreate=row({name:s,provider:s,adapter_type:s,capabilities:j.optional(),enabled:b.optional(),concurrency_limit:i.optional(),configuration:j.optional()});
export const DependencyCreate=row({depends_on_task_id:u,dependency_type:s});
export const AgentPatch=AgentCreate.partial();
export const WorkerPatch=row({status:z.enum(['disabled','online']).optional(),concurrency_limit:i.optional()});
export const WorkerRegister=row({machine_id:s,name:s,platform:s,capabilities:j,version:s,contract_version:i});
export const WorkerRegistered=row({worker_id:u,status:z.enum(['online','outdated']),contract_range:row({min:s,max:s})});
// The machine joins with the one-time code of `raf factory machine add` (owner's decision of 1 Dec, api.md "Joining a machine"): the code, then
// what a registration says of the machine, and the id of its mTLS certificate when it has one. The answer is the registration's plus the
// worker token, shown once.
export const WorkerJoin=row({code:s.min(8).max(256),machine_id:s,name:s,platform:s,capabilities:j,version:s,contract_version:i,certificate_id:s.min(1).max(63).optional()});
export const WorkerJoined=WorkerRegistered.extend({token_id:u,secret:s});
export const Heartbeat=row({capabilities:j.optional(),run_ids:z.array(u),stop_results:z.array(row({order_id:u,confirmed:b})).optional()});
export const HeartbeatAnswer=row({server_time:t,token_expires_at:t.nullable(),stop_orders:z.array(row({order_id:u,run_id:u,execution_id:u}))});
export const TokenCreate=row({name:s,role:z.enum(['owner','worker','relay','reader','registry','hub']),worker_id:u.optional(),expires_at:t.optional(),owner_id:u.optional(),session_ref:s.optional(),run_id:u.optional()});
export const TokenSecret=R.Token.extend({secret:s});
// The registry token of one run (api.md `POST /runs/{execution_id}/registry-token`): the secret is shown once, in the one answer.
export const RunRegistryToken=row({token_id:u,run_id:u,secret:s,expires_at:t});
export const DeviceCreate=row({name:s,platform:z.enum(['android','windows'])});
export const DeviceCode=R.Device.extend({code:s});
export const Enroll=row({code:s,name:s});
export const DeviceSessionSecret=R.DeviceSession.extend({secret:s});
export const MessageCreate=row({text:s,attachment_ids:z.array(u).optional()});
export const MessageAnswer=row({message:R.Message,task_id:u.nullable()});
// The hub contract owns the content fields; the envelope is fixed here.
export const HubItem=row({session_ref:s,key:s,kind:s,content:j});
export const PollAnswer=row({answer_key:s});
export const PollAnswerResponse=z.union([R.PollAnswerRequest,taskDecisionResponseSchema]);
export const PollAnswerResult=z.union([row({state:z.literal('accepted'),refusal_reason:s.optional(),hub_ref:s.optional()}),row({state:z.literal('refused'),refusal_reason:s,hub_ref:s.optional()})]);
export const PollResult=row({answer_key:s,answered_via:z.literal('telegram')});
export const InquiryCreate=row({problem:s,category:s,project_id:u.optional(),action:s.optional(),target:s.optional(),reuse_intent:z.enum(['standing','once']).optional()});
export const Verdict=z.union([row({record_id:u,verdict:z.literal('applies'),difference:s.optional(),conflicts_with:u.optional()}),row({record_id:u,verdict:z.enum(['not_applicable','outdated']),difference:s,conflicts_with:u.optional()}),row({record_id:u,verdict:z.literal('conflict'),difference:s,conflicts_with:u})]);
export const Gate=row({inquiry_id:u,question:s});
export const GateAnswer=z.union([row({pass:z.literal(true)}),row({pass:z.literal(false),records:z.array(R.RegistryRecord)})]);
export const RecordCreate=row({kind:s,scope_type:s,project_id:u.optional(),repository:s.optional(),machine_id:s.optional(),action:s.optional(),target:s.optional(),category:s,problem:s,decision:s,exceptions_text:s.optional(),grounds:s.optional(),consequences:s.optional(),reuse:s.optional(),tags:z.array(s).optional(),evidence:j.optional()});
export const Activate=row({ids:z.array(u).optional()});
export const RegistryPoll=row({inquiry_id:u,question:s,options:z.array(row({key:s,label:s,recommended:b.optional()}))});
export const RegistryPollAnswer=row({poll_id:u,display_line:s});
export const Capture=row({press_id:s,telegram_user_id:i,poll_id:u,option_index:i});
export const DraftPress=row({press_id:u,telegram_user_id:i});
export const DraftPressRegistration=row({press_id:u,expires_at:z.iso.datetime()});
export const RegulationCreate=row({clauses:j,basis_version_id:u.optional()});
const rightFields={action:s,target:j};
export const RightCheck=z.union([row({...rightFields,run_id:u,task_id:u.optional()}),row({...rightFields,session_id:s,task_id:u.optional()})]);
export const RightCheckAnswer=row({allowed:b,source:z.enum(['role','record','grant','refused','none']),ref:s.optional(),reason:s.optional()});
export const RightRequestCreate=z.union([row({...rightFields,run_id:u,reason:s,tried:s}),row({...rightFields,session_id:s,reason:s,tried:s})]);
export const RightRequestRecorded=row({id:u,state:z.enum(['open','call_owner','granted','refused'])});
export const RightAnswerCreate=z.union([row({answer:z.literal('grant'),reason:s.optional()}),row({answer:z.literal('refuse'),owner_act_ref:u.optional(),reason:s.optional()})]);
export const RightAnswerCreated=z.union([R.RightAnswer.extend({answer:z.literal('refuse')}),R.RightAnswer.extend({answer:z.literal('grant'),grant:R.RightGrant})]);
export const BlockAnswerOverride=row({choice:s.optional(),answer:s.optional(),reason:s});
export const SuspensionRestore=row({restore_reason:s});
export const IncidentCreate=row({agent_id:u,agent_version_id:u,task_id:u.optional(),run_id:u.optional(),event_key:s,class:s,clause_id:u.optional(),evidence:j,suspension_id:u.optional()});
export const MeasureCreate=row({incident_id:u,level:i,clause_id:u,evidence:j,circumstances:s,consequences:s,corrective_action_id:u.optional(),qualification_review_id:u.optional(),effect:j,term_until:t.optional(),restore_condition:s.optional()});
export const ChiefEngineer=row({agent_id:u});
export const Mode=row({mode:z.enum(['observe','enforce'])});
export const ArtifactContent=row({id:u,upload_state:z.enum(['pending','confirmed','removed']),size:i});
// history.md: the initiator and the author are never in the body, the API takes them from the token.
export const HistoryEventCreate=row({kind:s,rationale:s,related_event_ids:z.array(u).optional()});
export const ChronicleCreate=row({text:s,linked_event_ids:z.array(u).optional()});
export const HistoryErase=row({table:z.enum(['history_events','chronicle_entries']),id:u,reason:z.enum(['secret','personal_data'])});
export const HistoryErased=row({table:z.enum(['history_events','chronicle_entries']),id:u,reason:z.enum(['secret','personal_data']),erased_by:s,erased_at:t});
