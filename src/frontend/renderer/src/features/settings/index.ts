// What other features use of Settings.

export { HostIcon, DeviceIcon } from './remote-parts'

export { makerRank } from './providers/model-makers'
export { providerProblemOf } from './providers/provider-problem-kind'
export { CommandLine, LoadingDots, SetButton, SettingSwitch, Pill } from './controls'
export {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'

export { FlashContext, type GroupDef, type RowDef } from './model'
export { downloadToastActions, openProxySettings } from './proxy-action'
export { connectionText, routeName, mainRelayOrigin } from './host-text'

export { Notice, RowGroup, RowLine, RowShell, RowText } from './rows'

export { Segmented } from './segmented'
export { requestSeparateAgent } from './add-agent-request'

export { relayHostName } from './relay-text'
export { kindLabel } from './remote-text'
export { useDiscoveredHosts, useRereadDiscovered } from './use-discovered'
