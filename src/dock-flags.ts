export interface CodeArtsDockFlags {
  credits: boolean
  queue: boolean
  sidebar: boolean
  settingsEntry: boolean
  modelDetail: boolean
  autoClaim: boolean
  keepAliveDaemon: boolean
  queueWait: boolean
  transportEncrypt?: boolean
}

export const DEFAULT_DOCK_FLAGS: CodeArtsDockFlags = {
  credits: true,
  queue: true,
  sidebar: false,
  settingsEntry: true,
  modelDetail: true,
  autoClaim: false,
  keepAliveDaemon: false,
  queueWait: false,
  transportEncrypt: false,
}
