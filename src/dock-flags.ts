/**
 * Dock visibility flags, shared by the host routes and the browser card.
 *
 * Kept out of `web-status.ts` on purpose: the browser half needs the runtime
 * default, and importing web-status drags the whole host graph (including
 * `sm-crypto-v2`) into the client bundle, where `node:crypto` is not available.
 *
 * @module dsh-codearts/dock-flags
 */

/**
 * 对话底部那一行的显隐开关，外加侧边栏入口。
 *
 * 两个字段各管一件事：积分数字是常驻的，排队提示只在等开流时出现。分成两个开关
 * 是因为「不想常驻一个数字」和「别告诉我为什么在等」是两种完全不同的诉求。
 * `sidebar` 是第三件事：要不要在 DSH 侧边栏占一格（点开是整页版卡片）。
 */
export interface CodeArtsDockFlags {
  /** 剩余积分那一行。 */
  credits: boolean
  /** 上游排队位置提示（属于「Model 及其右侧」那一段，与 modelDetail 同进同退）。 */
  queue: boolean
  /** DSH 侧边栏里的 CodeArts 入口。 */
  sidebar: boolean
  /**
   * 设置左侧导航里的 CodeArts 入口（点开即整页版卡片）。
   *
   * 缺省 **显示**：用户找插件的第一反应是「设置里从左列找」，只挂在「内置插件 →
   * 详情页」里等于默认找不到（issue #7）。这一格与侧边栏那格不同 —— 设置导航本来就是
   * 给各个插件分组的，多一项不会挤到主界面。
   */
  settingsEntry: boolean
  /**
   * 「Model 及其右侧」（模型名、倍率、排队）。
   *
   * 只控制这一段：`Provider CodeArts` 是插件的身份标识，**常驻显示**，不受任何开关
   * 控制（用户点名要求）。关掉之后整行长这样：`积分 24,091 · Provider CodeArts`。
   */
  modelDetail: boolean
  /** 后台自动领取每日签到积分。缺省关：别默认替用户改动账号余额状态。 */
  autoClaim: boolean
  /**
   * 常驻凭证守护进程（在 DSH 之外续 refresh_token）。
   *
   * 缺省关：它会在系统里留一个后台进程，必须由用户主动打开。打开后 `/status` 的
   * `keeper` 字段会带上 pid 与最近一轮结果；进程被 kill 掉时这里会自动翻回 false。
   */
  keepAliveDaemon: boolean
  /**
   * 「排队时一直等到轮到」（issue #10）。
   *
   * 缺省关：打开后上游回排队拒绝时会提前开流保活并等最长 15 分钟，界面在等待期间
   * 就已经进入「回复中」—— 这是知情后主动选择的行为，不能默认替用户打开。
   */
  queueWait: boolean
  /**
   * SM4-GCM 传输加密开关。OpenAI 与 Anthropic 两条协议共用，缺省关闭。
   *
   * 打开后协商失败或加密请求被拒会自动回退明文，不会让聊天不可用。
   */
  transportEncrypt: boolean
}

/**
 * 开关的默认值：没有 settings provider（或老配置没这两个键）时保持原有行为 ——
 * 底部两行都显示；侧边栏相反，缺省不开（那一格是所有插件共用的全局座位）。
 * `modelDetail` 缺省开（保持老版本的样子），`autoClaim` 缺省关。
 */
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