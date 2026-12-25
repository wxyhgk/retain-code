// What other features use of the session's.

export { useFileDrop } from './attachments/use-file-drop'
export { isSessionOverlayOpen } from './session-overlay'
export { attachFiles } from './composer/attachments'
export { useHostInfo } from './composer/host-info'
export { HostMenuContent } from './new-session/host-menu'
export { TurnDots } from './turn-dots'
export { levelsTranslate, useLevelName, useSessionLevelName } from './composer/level-name'
export { useOptionNames } from './composer/option-names'
export { refreshPreparedForAgent, readFirstOptions } from './new-session/prepared'
export { formatBrowserAnnotationsPrompt } from './composer/browser-annotations'
export {
  deletedSessionMentionIds,
  dropUngrantedDraftMentions,
  type AddSessionMentionInput,
} from './composer/session-mentions'
export { StartFoot } from './composer/start-foot'
export { ThemedTools } from './composer/themed-tools'
export { SessionFamilyMenu } from './session-family-menu'
export { useSessionFamily } from './session-header-hooks'
export { draftSend, keepDraftSend } from './composer/draft-send'
export { observeNearView } from './media/near-view'

export { ReplyContext } from './markdown/live'
export { formulaSource } from './markdown/formula-copy'
export { useHeaderChip } from './header-chip'
export { resolveHostDefaultAgent } from './new-session/default-agent'
export { canStart } from './new-session/start-options'
export { sessionLinkProps, openLinkIn } from './open-link'
export { useCopied } from './entries/use-copied'
export { chooseWorkflow } from './new-session/workflow-choice'

export { type BlockProps } from './markdown/code-frame'

export { MessagePicture } from './media/message-picture'
export {
  draggedPicture,
  pictureError,
  pictureFile,
  type MessagePictureRef,
} from './media/picture-source'
export {
  attachReturnAnchor,
  attachScaleHold,
  leaveThread,
  placeAtTop,
  readingPosition,
  sideChatPlace,
} from './reading-position'
export {
  evaluateSessionsForComposer,
  findFrontComposer,
  findMountedComposers,
  type MountedComposerTarget,
} from './composer/composer-targets'
export { subagentModelName } from './subagent/model'
export { useSessionView } from './use-thread'
export { readDraft, writeDraft } from './composer/drafts'
export {
  addToComposer,
  appendComposerText,
  showPassage,
  type PromptBoxState,
} from './composer/use-prompt-box'
export { useSessionHost } from './entries/session-host'
export { BlockCopy, BlockFrame, BlockSpacer, PreviewSourceSwitch } from './markdown/block-frame'

export { SendFace } from './composer/send-face'
export { METER } from './composer/context-reading'
export {
  groupPlanLimits,
  isPlanLimitStale,
  type PlanLimitGroup,
  type PlanLimitItem,
} from './composer/plan-limit-groups'
