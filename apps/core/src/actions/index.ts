import type { z } from 'zod';
import { AssistantRevokeInput, AssistantRevokeOutput, assistantActions } from './assistants.js';
import type { ActionDef } from '@ztr/sdk';
import type { ExecuteDeps } from '../registry/execute.js';
import {
  ApprovalDecideInput,
  ApprovalDecideOutput,
  ApprovalIdInput,
  ApprovalListInput,
  ApprovalListOutput,
  ApprovalDetail,
  approvalActions,
} from './approvals.js';
import {
  AutoSendLimitCloseInput,
  AutoSendLimitCloseOutput,
  AutoSendLimitListInput,
  AutoSendLimitListOutput,
  AutoSendLimitOpenInput,
  AutoSendLimitOpenOutput,
  autoSendLimitActions,
} from './auto-send-limits.js';
import {
  DealCreateInput,
  DealGetInput,
  DealGetOutput,
  DealListInput,
  DealListOutput,
  StageSummaryInput,
  StageSummaryOutput,
  DealMoveInput,
  DealDeleteInput,
  DealDeleteOutput,
  DealUpdateInput,
  DealView,
  PipelineGetInput,
  PipelineGetOutput,
  StagesUpdateInput,
  pipelineActions,
} from './pipeline.js';
import {
  ContactListCreateInput,
  ContactListCreateOutput,
  ContactListListInput,
  ContactListListOutput,
  ContactListMembersInput,
  ContactListMembersOutput,
  ContactListPreviewInput,
  ContactListPreviewOutput,
  ContactListSnapshotInput,
  ContactListSnapshotOutput,
  ContactListUpdateInput,
  ContactListView,
  listActions,
} from './lists.js';
import {
  ContactPointAddInput,
  ContactPointAddOutput,
  DuplicatesListInput,
  DuplicatesListOutput,
  MergeUndoInput,
  MergeUndoOutput,
  OrganizationGetOutput,
  OrganizationCreateInput,
  OrganizationCreateOutput,
  OrganizationIdInput,
  OrganizationListInput,
  OrganizationListOutput,
  PersonCreateInput,
  PersonCreateOutput,
  PersonIdInput,
  PersonListInput,
  PersonListOutput,
  PersonStagesInput,
  PersonStagesOutput,
  PersonMergeInput,
  PersonMergeOutput,
  PersonUpdateInput,
  PersonUpdateOutput,
  PersonGetOutput,
  peopleActions,
} from './people.js';
import { PermissionHistoryInput, PermissionHistoryOutput, PermissionRecordInput, PermissionRecordOutput, SuppressionAddInput, SuppressionAddOutput, SuppressionCheckInput, SuppressionCheckOutput, SuppressionRemoveInput, SuppressionRemoveOutput, permissionActions } from './permission.js';
import { PolicyExplainInput, PolicyExplainOutput, PolicySettingsGetInput, PolicySettingsUpdateInput, PolicySettingsView, policyActions } from './policy.js';
import { SendingRulesGetInput, SendingRulesUpdateInput, SendingRulesView, sendingRulesActions } from './sending-rules.js';
import { ImportGetInput, ImportGetOutput, ImportPreviewInput, ImportPreviewOutput, ImportStartInput, ImportStartOutput, importActions } from './import.js';
import { FormCreateInput, FormGetInput, FormListInput, FormListOutput, FormUpdateInput, FormView, formActions } from './forms.js';
import { ConnectionListInput, ConnectionListOutput, connectionActions } from './connections.js';
import { CredentialDeleteInput, CredentialDeleteOutput, CredentialListInput, CredentialListOutput, CredentialSetInput, CredentialSetOutput, credentialActions } from './credentials.js';
import { UsageCheckBudgetInput, UsageCheckBudgetOutput, UsageReserveInput, UsageReserveOutput, UsageSettleInput, UsageSettleOutput, UsageSummaryInput, UsageSummaryOutput, usageActions } from './usage.js';
import { LimitsGetInput, LimitsUpdateInput, LimitsView, limitsActions } from './limits.js';
import { notificationActions } from './notifications.js';
import { MailboxConnectBoughtInput, MailboxConnectInput, MailboxIdInput, MailboxListInput, MailboxListOutput, MailboxOAuthInfoInput, MailboxOAuthInfoOutput, MailboxOAuthStartInput, MailboxOAuthStartOutput, MailboxSendTestInput, MailboxSendTestOutput, MailboxUpdateCapInput, MailboxView, mailboxActions } from './mailboxes.js';
import { DispatchCancelInput, DispatchCancelOutput, DispatchChannelCreateInput, DispatchChannelCreateOutput, DispatchEditDraftInput, DispatchEditDraftOutput, DispatchIdInput, DispatchListInput, DispatchListOutput, DispatchResolveHeldInput, DispatchResolveHeldOutput, DispatchView, dispatchActions } from './dispatch.js';
import { EnrollmentListInput, EnrollmentListOutput, CampaignActivateOutput, CampaignCreateInput, CampaignEnrollInput, CampaignEnrollOutput, CampaignIdInput, CampaignListInput, CampaignListOutput, CampaignPauseInput, CampaignPauseOutput, CampaignUnenrollInput, CampaignUnenrollOutput, CampaignUpdateInput, CampaignView, CampaignStepTypesInput, CampaignStepTypesOutput, CampaignStepsForPickerOutput, campaignActions } from './campaigns.js';
import { PeopleExportInput, PeopleExportOutput, peopleExportActions } from './people-export.js';
import { PrivacyEraseInput, PrivacyEraseOutput, PrivacyErasureGetInput, PrivacyErasureView, PrivacyExportInput, PrivacyExportOutput, privacyActions } from './privacy.js';
import { ToolCheckInput, ToolCheckOutput, ToolConfigureInput, ToolConnectInput, ToolConnectOutput, ToolIdInput, ToolProviderInput, ToolInstallInput, ToolInstallOutput, ToolListInput, ToolResolveInput, ToolResolveOutput, ToolListOutput, ToolRiskAckInput, ToolRiskAckOutput, ToolStatusView, ToolUninstallInput, ToolUninstallOutput, ToolUpgradeInput, toolActions } from './tools.js';
import { SystemDescribeInput, SystemDescription, UiManifest, UiManifestInput, uiActions } from './ui.js';
import { ConversationCloseOutput, ConversationGetOutput, ConversationIdInput, ConversationListInput, ConversationListOutput, ConversationResolveInput, ConversationResolveOutput, ReplyDraftInput, ReplyDraftOutput, inboxActions } from './inbox.js';
import { TodayGetInput, TodayGetOutput, todayActions } from './today.js';
import { DashboardActivityInput, DashboardActivityOutput, DashboardDecisionsInput, DashboardDecisionsOutput, DashboardGetInput, DashboardGetOutput, dashboardActions } from './dashboard.js';
import { AiConfigureInput, AiConfigureOutput, AiModelsInput, AiModelsOutput, AiProvidersInput, AiProvidersOutput, AiStatusInput, AiStatusOutput, aiActions } from './ai.js';
import { OfferInterviewNextInput, OfferInterviewNextOutput, OfferSaveInput, OfferSaveOutput, offerActions } from './offer.js';
import { HandMessageInput, HandMessageOutput, HandSentInput, HandSentOutput, handActions } from './hand.js';
import { ToolJobIdInput, ToolJobListInput, ToolJobListOutput, ToolJobView, toolJobActions } from './tool-jobs.js';
import { DesiredStateInput, DesiredStateOutput, desiredStateActions } from '../tools/desired-state.js';
import { SecretLinkStatusInput, SecretLinkStatusOutput, SecretRequestLinkInput, SecretRequestLinkOutput, secretActions } from './secrets.js';
import { WizardNextInput, WizardResetInput, WizardSkipInput, WizardSequenceDraftInput, WizardSequenceDraftOutput, wizardActions } from './wizard.js';
import { WizardViewSchema } from '../wizard/engine.js';
import { sequenceActions } from './sequence.js';
import { TimelineInput, TimelineOutput } from '../people/timeline.js';
import { ProspectingSourcesListInput, ProspectingSourcesListOutput, prospectingActions } from './prospecting.js';
import { InboxChannelsListInput, InboxChannelsListOutput, inboxChannelActions } from './inbox-channels.js';
import { CallbackTaskCreateInput, CallbackTaskCreateOutput, taskActions } from './tasks.js';
import { RouteDismissInput, RouteDismissOutput, RouteSuggestInput, RouteSuggestOutput, routeActions } from './routes.js';
import { SystemNextInput, SystemNextOutput, SystemNextSkipInput, SystemNextSkipOutput, nextActions } from './next.js';
import { SystemUpdateCheckInput, SystemUpdateGetInput, SystemUpdateGetOutput, SystemUpdateInstallInput, SystemUpdateInstallOutput, SystemUpdateSettingsInput, updateActions } from './updates.js';
import { RunViewSchema, RunsGetInput, RunsListInput, RunsListOutput, runActions } from './runs.js';
import { LaunchCreateInput, LaunchCreateOutput, LaunchIdInput, LaunchMessagesInput, LaunchMessagesOutput, LaunchReviewOutput, LaunchSubmitInput, LaunchSubmitOutput, LaunchListInput, LaunchListOutput, LaunchRemoveRecipientInput, LaunchRemoveRecipientOutput, LaunchStateOutput, LaunchView, CampaignSendersInput, CampaignSendersOutput, launchActions } from './launches.js';

/** Every action core registers itself (tool actions come from the tool loader). */
export function coreActions(deps: ExecuteDeps): ActionDef<any, any>[] {
  return [...approvalActions(deps), ...autoSendLimitActions(), ...peopleActions(deps as { modules?: import('../tools/install.js').ToolRuntime }), ...pipelineActions(), ...listActions(), ...permissionActions(), ...policyActions(), ...sendingRulesActions(), ...importActions(), ...formActions(), ...credentialActions(deps as { modules?: import('../tools/install.js').ToolRuntime }), ...connectionActions(deps as ExecuteDeps & { modules?: import('../tools/install.js').ToolRuntime }), ...dispatchActions(deps as { modules?: import('../tools/install.js').ToolRuntime }), ...usageActions({ db: deps.db, modules: (deps as { modules?: import('../tools/install.js').ToolRuntime }).modules }), ...limitsActions(), ...notificationActions(), ...mailboxActions({ db: deps.db }), ...campaignActions(deps as { modules?: import('../tools/install.js').ToolRuntime }), ...launchActions(deps), ...privacyActions(), ...peopleExportActions(), ...toolActions(deps), ...inboxActions({ db: deps.db }), ...todayActions(), ...dashboardActions(deps as ExecuteDeps & { modules?: import('../tools/install.js').ToolRuntime }), ...aiActions({ db: deps.db }), ...offerActions({ db: deps.db }), ...handActions(), ...uiActions(deps), ...toolJobActions(), ...desiredStateActions(deps), ...secretActions(deps), ...wizardActions(undefined, { db: deps.db }), ...sequenceActions(), ...prospectingActions(deps), ...inboxChannelActions(deps), ...taskActions(), ...routeActions(deps as ExecuteDeps & { modules?: import('../tools/install.js').ToolRuntime }), ...nextActions(deps as ExecuteDeps & { modules?: import('../tools/install.js').ToolRuntime }), ...runActions(deps as ExecuteDeps & { modules?: import('../tools/install.js').ToolRuntime }), ...assistantActions(), ...updateActions(deps as { updates?: import('../updates/runtime.js').UpdateRuntime })];
}

/** The JSON form of `T` as it crosses REST: dates become ISO strings. */
export type Wire<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;

type Entry<I extends z.ZodType, O extends z.ZodType> = { input: z.input<I>; output: Wire<z.output<O>> };

/** Typed map of core actions for `@ztr/client`: what a caller sends and what REST returns. */
export interface ActionMap {
  'approvals.list': Entry<typeof ApprovalListInput, typeof ApprovalListOutput>;
  'approvals.get': Entry<typeof ApprovalIdInput, typeof ApprovalDetail>;
  'approvals.decide': Entry<typeof ApprovalDecideInput, typeof ApprovalDecideOutput>;
  'auto_send_limits.open': Entry<typeof AutoSendLimitOpenInput, typeof AutoSendLimitOpenOutput>;
  'auto_send_limits.close': Entry<typeof AutoSendLimitCloseInput, typeof AutoSendLimitCloseOutput>;
  'auto_send_limits.list': Entry<typeof AutoSendLimitListInput, typeof AutoSendLimitListOutput>;
  'pipeline.get': Entry<typeof PipelineGetInput, typeof PipelineGetOutput>;
  'pipeline.stages.update': Entry<typeof StagesUpdateInput, typeof PipelineGetOutput>;
  'deals.create': Entry<typeof DealCreateInput, typeof DealView>;
  'deals.update': Entry<typeof DealUpdateInput, typeof DealView>;
  'deals.move': Entry<typeof DealMoveInput, typeof DealView>;
  'deals.delete': Entry<typeof DealDeleteInput, typeof DealDeleteOutput>;
  'deals.list': Entry<typeof DealListInput, typeof DealListOutput>;
  'deals.get': Entry<typeof DealGetInput, typeof DealGetOutput>;
  'deals.stage_summary': Entry<typeof StageSummaryInput, typeof StageSummaryOutput>;
  'lists.create': Entry<typeof ContactListCreateInput, typeof ContactListCreateOutput>;
  'lists.update': Entry<typeof ContactListUpdateInput, typeof ContactListView>;
  'lists.list': Entry<typeof ContactListListInput, typeof ContactListListOutput>;
  'lists.preview': Entry<typeof ContactListPreviewInput, typeof ContactListPreviewOutput>;
  'lists.snapshot': Entry<typeof ContactListSnapshotInput, typeof ContactListSnapshotOutput>;
  'lists.add_people': Entry<typeof ContactListMembersInput, typeof ContactListMembersOutput>;
  'lists.remove_people': Entry<typeof ContactListMembersInput, typeof ContactListMembersOutput>;
  'people.create': Entry<typeof PersonCreateInput, typeof PersonCreateOutput>;
  'people.get': Entry<typeof PersonIdInput, typeof PersonGetOutput>;
  'people.list': Entry<typeof PersonListInput, typeof PersonListOutput>;
  'people.timeline': Entry<typeof TimelineInput, typeof TimelineOutput>;
  'people.stages': Entry<typeof PersonStagesInput, typeof PersonStagesOutput>;
  'people.update': Entry<typeof PersonUpdateInput, typeof PersonUpdateOutput>;
  'people.export': Entry<typeof PeopleExportInput, typeof PeopleExportOutput>;
  'people.contact_points.add': Entry<typeof ContactPointAddInput, typeof ContactPointAddOutput>;
  'organizations.get': Entry<typeof OrganizationIdInput, typeof OrganizationGetOutput>;
  'organizations.list': Entry<typeof OrganizationListInput, typeof OrganizationListOutput>;
  'organizations.create': Entry<typeof OrganizationCreateInput, typeof OrganizationCreateOutput>;
  'people.duplicates.list': Entry<typeof DuplicatesListInput, typeof DuplicatesListOutput>;
  'people.merge': Entry<typeof PersonMergeInput, typeof PersonMergeOutput>;
  'people.merge.undo': Entry<typeof MergeUndoInput, typeof MergeUndoOutput>;
  'permission.record': Entry<typeof PermissionRecordInput, typeof PermissionRecordOutput>;
  'permission.history': Entry<typeof PermissionHistoryInput, typeof PermissionHistoryOutput>;
  'suppression.add': Entry<typeof SuppressionAddInput, typeof SuppressionAddOutput>;
  'suppression.check': Entry<typeof SuppressionCheckInput, typeof SuppressionCheckOutput>;
  'suppression.remove': Entry<typeof SuppressionRemoveInput, typeof SuppressionRemoveOutput>;
  'policy.explain': Entry<typeof PolicyExplainInput, typeof PolicyExplainOutput>;
  'policy.settings.get': Entry<typeof PolicySettingsGetInput, typeof PolicySettingsView>;
  'policy.settings.update': Entry<typeof PolicySettingsUpdateInput, typeof PolicySettingsView>;
  'tools.sending_rules.get': Entry<typeof SendingRulesGetInput, typeof SendingRulesView>;
  'tools.sending_rules.update': Entry<typeof SendingRulesUpdateInput, typeof SendingRulesView>;
  'import.csv.preview': Entry<typeof ImportPreviewInput, typeof ImportPreviewOutput>;
  'import.csv.start': Entry<typeof ImportStartInput, typeof ImportStartOutput>;
  'import.get': Entry<typeof ImportGetInput, typeof ImportGetOutput>;
  'forms.create': Entry<typeof FormCreateInput, typeof FormView>;
  'forms.update': Entry<typeof FormUpdateInput, typeof FormView>;
  'forms.list': Entry<typeof FormListInput, typeof FormListOutput>;
  'forms.get': Entry<typeof FormGetInput, typeof FormView>;
  'connections.list': Entry<typeof ConnectionListInput, typeof ConnectionListOutput>;
  'credentials.list': Entry<typeof CredentialListInput, typeof CredentialListOutput>;
  'credentials.set': Entry<typeof CredentialSetInput, typeof CredentialSetOutput>;
  'credentials.delete': Entry<typeof CredentialDeleteInput, typeof CredentialDeleteOutput>;
  'dispatch.list': Entry<typeof DispatchListInput, typeof DispatchListOutput>;
  'dispatch.get': Entry<typeof DispatchIdInput, typeof DispatchView>;
  'dispatch.edit_draft': Entry<typeof DispatchEditDraftInput, typeof DispatchEditDraftOutput>;
  'dispatch.cancel': Entry<typeof DispatchCancelInput, typeof DispatchCancelOutput>;
  'dispatch.resolve_held': Entry<typeof DispatchResolveHeldInput, typeof DispatchResolveHeldOutput>;
  'dispatch.channel.create': Entry<typeof DispatchChannelCreateInput, typeof DispatchChannelCreateOutput>;
  'usage.summary': Entry<typeof UsageSummaryInput, typeof UsageSummaryOutput>;
  'limits.get': Entry<typeof LimitsGetInput, typeof LimitsView>;
  'limits.update': Entry<typeof LimitsUpdateInput, typeof LimitsView>;
  'mailboxes.connect': Entry<typeof MailboxConnectInput, typeof MailboxView>;
  'mailboxes.connect_bought': Entry<typeof MailboxConnectBoughtInput, typeof MailboxView>;
  'mailboxes.list': Entry<typeof MailboxListInput, typeof MailboxListOutput>;
  'mailboxes.check': Entry<typeof MailboxIdInput, typeof MailboxView>;
  'mailboxes.pause': Entry<typeof MailboxIdInput, typeof MailboxView>;
  'mailboxes.resume': Entry<typeof MailboxIdInput, typeof MailboxView>;
  'mailboxes.update_cap': Entry<typeof MailboxUpdateCapInput, typeof MailboxView>;
  'mailboxes.send_test': Entry<typeof MailboxSendTestInput, typeof MailboxSendTestOutput>;
  'mailboxes.oauth_info': Entry<typeof MailboxOAuthInfoInput, typeof MailboxOAuthInfoOutput>;
  'mailboxes.oauth_start': Entry<typeof MailboxOAuthStartInput, typeof MailboxOAuthStartOutput>;
  'campaigns.create': Entry<typeof CampaignCreateInput, typeof CampaignView>;
  'campaigns.update': Entry<typeof CampaignUpdateInput, typeof CampaignView>;
  'campaigns.get': Entry<typeof CampaignIdInput, typeof CampaignView>;
  'campaigns.steps_for_picker': Entry<typeof CampaignIdInput, typeof CampaignStepsForPickerOutput>;
  'campaigns.list': Entry<typeof CampaignListInput, typeof CampaignListOutput>;
  'campaigns.step_types': Entry<typeof CampaignStepTypesInput, typeof CampaignStepTypesOutput>;
  'campaigns.activate': Entry<typeof CampaignIdInput, typeof CampaignActivateOutput>;
  'campaigns.pause': Entry<typeof CampaignPauseInput, typeof CampaignPauseOutput>;
  'campaigns.enroll': Entry<typeof CampaignEnrollInput, typeof CampaignEnrollOutput>;
  'campaigns.unenroll': Entry<typeof CampaignUnenrollInput, typeof CampaignUnenrollOutput>;
  'campaigns.launches.create': Entry<typeof LaunchCreateInput, typeof LaunchCreateOutput>;
  'campaigns.launches.review': Entry<typeof LaunchIdInput, typeof LaunchReviewOutput>;
  'campaigns.launches.messages': Entry<typeof LaunchMessagesInput, typeof LaunchMessagesOutput>;
  'campaigns.launches.submit': Entry<typeof LaunchSubmitInput, typeof LaunchSubmitOutput>;
  'campaigns.senders': Entry<typeof CampaignSendersInput, typeof CampaignSendersOutput>;
  'campaigns.launches.get': Entry<typeof LaunchIdInput, typeof LaunchView>;
  'campaigns.launches.list': Entry<typeof LaunchListInput, typeof LaunchListOutput>;
  'campaigns.launches.remove_recipient': Entry<typeof LaunchRemoveRecipientInput, typeof LaunchRemoveRecipientOutput>;
  'campaigns.launches.pause': Entry<typeof LaunchIdInput, typeof LaunchStateOutput>;
  'campaigns.launches.resume': Entry<typeof LaunchIdInput, typeof LaunchStateOutput>;
  'campaigns.launches.cancel': Entry<typeof LaunchIdInput, typeof LaunchStateOutput>;
  'enrollments.list': Entry<typeof EnrollmentListInput, typeof EnrollmentListOutput>;
  'privacy.export_person': Entry<typeof PrivacyExportInput, typeof PrivacyExportOutput>;
  'privacy.erase_person': Entry<typeof PrivacyEraseInput, typeof PrivacyEraseOutput>;
  'privacy.erasure.get': Entry<typeof PrivacyErasureGetInput, typeof PrivacyErasureView>;
  'tools.list': Entry<typeof ToolListInput, typeof ToolListOutput>;
  'tools.status': Entry<typeof ToolIdInput, typeof ToolStatusView>;
  'tools.install': Entry<typeof ToolInstallInput, typeof ToolInstallOutput>;
  'tools.resolve': Entry<typeof ToolResolveInput, typeof ToolResolveOutput>;
  'system.next': Entry<typeof SystemNextInput, typeof SystemNextOutput>;
  'system.update.get': Entry<typeof SystemUpdateGetInput, typeof SystemUpdateGetOutput>;
  'system.update.check': Entry<typeof SystemUpdateCheckInput, typeof SystemUpdateGetOutput>;
  'system.update.settings': Entry<typeof SystemUpdateSettingsInput, typeof SystemUpdateGetOutput>;
  'system.update.install': Entry<typeof SystemUpdateInstallInput, typeof SystemUpdateInstallOutput>;
  'system.next.skip': Entry<typeof SystemNextSkipInput, typeof SystemNextSkipOutput>;
  'runs.get': Entry<typeof RunsGetInput, typeof RunViewSchema>;
  'runs.list': Entry<typeof RunsListInput, typeof RunsListOutput>;
  'tools.configure': Entry<typeof ToolConfigureInput, typeof ToolStatusView>;
  'tools.check': Entry<typeof ToolCheckInput, typeof ToolCheckOutput>;
  'tools.acknowledge_risk': Entry<typeof ToolRiskAckInput, typeof ToolRiskAckOutput>;
  'tools.pause': Entry<typeof ToolIdInput, typeof ToolStatusView>;
  'tools.resume': Entry<typeof ToolIdInput, typeof ToolStatusView>;
  'tools.upgrade': Entry<typeof ToolUpgradeInput, typeof ToolStatusView>;
  'tools.uninstall': Entry<typeof ToolUninstallInput, typeof ToolUninstallOutput>;
  'inbox.conversations.list': Entry<typeof ConversationListInput, typeof ConversationListOutput>;
  'inbox.conversations.get': Entry<typeof ConversationIdInput, typeof ConversationGetOutput>;
  'inbox.conversations.resolve_review': Entry<typeof ConversationResolveInput, typeof ConversationResolveOutput>;
  'inbox.conversations.close': Entry<typeof ConversationIdInput, typeof ConversationCloseOutput>;
  'inbox.reply.draft': Entry<typeof ReplyDraftInput, typeof ReplyDraftOutput>;
  'inbox.channels.list': Entry<typeof InboxChannelsListInput, typeof InboxChannelsListOutput>;
  'tasks.callback.create': Entry<typeof CallbackTaskCreateInput, typeof CallbackTaskCreateOutput>;
  'today.get': Entry<typeof TodayGetInput, typeof TodayGetOutput>;
  'dashboard.get': Entry<typeof DashboardGetInput, typeof DashboardGetOutput>;
  'dashboard.activity': Entry<typeof DashboardActivityInput, typeof DashboardActivityOutput>;
  'dashboard.decisions': Entry<typeof DashboardDecisionsInput, typeof DashboardDecisionsOutput>;
  'ui.manifest': Entry<typeof UiManifestInput, typeof UiManifest>;
  'system.describe': Entry<typeof SystemDescribeInput, typeof SystemDescription>;
  'ai.configure': Entry<typeof AiConfigureInput, typeof AiConfigureOutput>;
  'ai.status': Entry<typeof AiStatusInput, typeof AiStatusOutput>;
  'ai.providers': Entry<typeof AiProvidersInput, typeof AiProvidersOutput>;
  'ai.models': Entry<typeof AiModelsInput, typeof AiModelsOutput>;
  'tools.connect': Entry<typeof ToolConnectInput, typeof ToolConnectOutput>;
  'tools.disconnect': Entry<typeof ToolProviderInput, typeof ToolStatusView>;
  'tools.set_default': Entry<typeof ToolProviderInput, typeof ToolStatusView>;
  'offer.interview.next': Entry<typeof OfferInterviewNextInput, typeof OfferInterviewNextOutput>;
  'offer.save': Entry<typeof OfferSaveInput, typeof OfferSaveOutput>;
  'outreach.hand.message': Entry<typeof HandMessageInput, typeof HandMessageOutput>;
  'outreach.hand.sent': Entry<typeof HandSentInput, typeof HandSentOutput>;
  'tool_jobs.list': Entry<typeof ToolJobListInput, typeof ToolJobListOutput>;
  'tool_jobs.get': Entry<typeof ToolJobIdInput, typeof ToolJobView>;
  'tool_jobs.cancel': Entry<typeof ToolJobIdInput, typeof ToolJobView>;
  'system.desired_state': Entry<typeof DesiredStateInput, typeof DesiredStateOutput>;
  'secrets.request_link': Entry<typeof SecretRequestLinkInput, typeof SecretRequestLinkOutput>;
  'secrets.link_status': Entry<typeof SecretLinkStatusInput, typeof SecretLinkStatusOutput>;
  'usage.check_budget': Entry<typeof UsageCheckBudgetInput, typeof UsageCheckBudgetOutput>;
  'usage.reserve': Entry<typeof UsageReserveInput, typeof UsageReserveOutput>;
  'usage.settle': Entry<typeof UsageSettleInput, typeof UsageSettleOutput>;
  'wizard.next': Entry<typeof WizardNextInput, typeof WizardViewSchema>;
  'wizard.reset': Entry<typeof WizardResetInput, typeof WizardViewSchema>;
  'wizard.skip': Entry<typeof WizardSkipInput, typeof WizardViewSchema>;
  'wizard.sequence.draft': Entry<typeof WizardSequenceDraftInput, typeof WizardSequenceDraftOutput>;
  'prospecting.sources.list': Entry<typeof ProspectingSourcesListInput, typeof ProspectingSourcesListOutput>;
  'routes.suggest': Entry<typeof RouteSuggestInput, typeof RouteSuggestOutput>;
  'routes.suggest_ranked': Entry<typeof RouteSuggestInput, typeof RouteSuggestOutput>;
  'routes.dismiss': Entry<typeof RouteDismissInput, typeof RouteDismissOutput>;
  'assistants.revoke': Entry<typeof AssistantRevokeInput, typeof AssistantRevokeOutput>;
}
