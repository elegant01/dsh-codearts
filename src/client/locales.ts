export interface CodeArtsSettingsKey {
  tabLabel: string
  tabsLabel: string
  tabAccounts: string
  tabModels: string
  tabUsage: string
  cardTitle: string
  statusSignedIn: string
  statusSignedOut: string
  statusExpired: string
  descSignedIn: string
  descSignedOut: string
  /** 首次读取状态期间不能说「未登录」，用一个中立词。 */
  statusLoading: string
  /** 状态接口整个失败（服务没起 / 路由 404）时的标题栏文案。 */
  statusUnavailable: string
  descLoading: string
  /** {message} 是底层错误（HTTP 500 / Failed to fetch 之类）。 */
  loadFailed: string
  retry: string
  storedMeta: string
  storedMetaNoLabel: string
  refresh: string
  clearToken: string
  /** 「清除全部凭据」左侧的影响说明。 */
  clearTokenHint: string
  /** 账号行尾「⋯」菜单的按钮名（无障碍标签）。 */
  accountMore: string
  tokenLabel: string
  tokenPlaceholder: string
  labelLabel: string
  labelPlaceholder: string
  saveToken: string
  expiredHint: string
  accountsTitle: string
  accountRemove: string
  /** 重新登录这个账号：新凭证写回原条目，不会多出一条。 */
  accountRelogin: string
  /** 该账号正在浏览器里授权。 */
  reloginPending: string
  /** 「重新登录」却登了另一个账号：已作为新账号添加，原账号未动。 */
  reloginOtherAccount: string
  addAccount: string
  pasteTokenAdd: string
  accountsRotateHint: string
  accountNeedsSignIn: string
  accountNoKey: string
  accountStored: string
  accountExpires: string
  accountExpired: string
  modelsTitle: string
  optionalModelsHint: string
  optionalModelsAllHint: string
  selectedCount: string
  selectAll: string
  benefit: string
  benefitBlocked: string
  benefitBlockedHint: string
  modelImages: string
  modelInvoked: string
  modelOffPeakDiscount: string
  modelBusyNow: string
  modelError: string
  testModel: string
  testingModel: string
  testOk: string
  testFailed: string
  refreshModels: string
  refreshing: string
  refreshed: string
  refreshStale: string
  refreshFailed: string
  saveModels: string
  saving: string
  saved: string
  signIn: string
  signingIn: string
  openManually: string
  manualToken: string
  /** AK/SK 登录（本地保存，与 OAuth 账号共存）。 */
  akskLogin: string
  akskToolbarAdd: string
  akskAccessKeyLabel: string
  akskAccessKeyPlaceholder: string
  akskSecretKeyLabel: string
  akskSecretKeyPlaceholder: string
  akskSecurityTokenLabel: string
  akskSecurityTokenPlaceholder: string
  akskSave: string
  akskClear: string
  akskActiveHint: string
  akskInactiveHint: string
  akskTag: string
  akskClaimHint: string
  loginFailed: string
  /** 远程部署：浏览器回调打不到服务器时，粘贴地址栏里的回调地址（issue #26）。 */
  remoteCallbackHint: string
  remoteCallbackLabel: string
  remoteCallbackPlaceholder: string
  remoteCallbackSubmit: string
  remoteCallbackSubmitted: string
  remoteCallbackFailed: string
  modelsLoading: string
  usageTitle: string
  usageToday: string
  usageRange: string
  usageStatTokens: string
  usageStatIn: string
  usageStatThinking: string
  usageTipInput: string
  usageTipOutput: string
  usageTipReasoning: string
  usageTipCached: string
  usageTipNoCache: string
  usageTipRequests: string
  usageTipHit: string
  usageStatHit: string
  usageStatRequests: string
  /** 今日失败率（失败 /（成功 + 失败））。 */
  usageStatFailures: string
  usageStatFailureCount: string
  /** 首字延迟（P95，毫秒）。 */
  usageStatLatency: string
  usageStatLatencyDetail: string
  usageStatLatencyEmpty: string
  /** 行内的上下文窗口 / 最大输出（`1M · 64K`）。 */
  modelSpec: string
  modelSpecTitle: string
  /** 模型行里的窗口按钮与弹层（issue #9）。 */
  modelWindowLabel: string
  modelWindowTitle: string
  modelWindowHeading: string
  modelWindowFollow: string
  modelWindowHint: string
  modelOutputLabel: string
  modelOutputHeading: string
  modelOutputHint: string
  concurrencyLabel: string
  concurrencyLess: string
  concurrencyMore: string
  concurrencyHint: string
  concurrencyShortHint: string
  /** 账号暂停/置顶。 */
  accountPaused: string
  accountPinned: string
  /** 「启用」开关的标签：关掉即暂停，不参与轮转。 */
  accountEnabled: string
  accountPin: string
  accountUnpin: string
  accountToday: string
  /** 体检（doctor）区块。 */
  doctorTitle: string
  doctorHint: string
  doctorRun: string
  doctorRunning: string
  doctorFailed: string
  doctorCheckAccount: string
  doctorCheckRuntime: string
  doctorCheckAccounts: string
  doctorCheckModels: string
  doctorCheckUsage: string
  doctorCheckPiAi: string
  doctorHintNoAccount: string
  doctorHintAccountStale: string
  doctorHintAccountNoKey: string
  doctorHintAccountExpired: string
  doctorHintEmptyCatalog: string
  doctorHintUsageMissing: string
  doctorHintDshHome: string
  doctorHintPiAi: string
  doctorHintOther: string
  /**
   * 趋势两张图的标题与悬停提示（本月每日 / 今天逐小时）。
   * 键名里的 Week 是历史遗留：那张图铺的是 `TREND_DAYS` = 35 天（5 周），不是 7 天。
   */
  usageTrendWeek: string
  usageTrendHour: string
  usageTrendHint: string
  /** 逐小时是本次新增口径，启用前的小时不回填。 */
  usageTrendHourEmpty: string
  /** 热力图顶上的星期行（周一…周日，空格分隔，前端 split(' ') 成 7 列）。 */
  usageHeatWeekdays: string
  /** 热力图档位图例的两端：少 ▢▢▢▢▢ 多。 */
  usageHeatLess: string
  usageHeatMore: string
  usageRequests: string
  usageByAccount: string
  usageRequestCount: string
  usageTokens: string
  /** 带缓存命中输入的那一版（上游不给缓存字段时仍用 usageTokens）。 */
  usageCompact: string
  /** 缓存命中率（`命中 76%`）。 */
  usageCacheHit: string
  /** 接在输出数字后面的思考 token（`输出 697（思考 505）`）；没有思考量时不拼。 */
  usageAllTime: string
  usageByModel: string
  usageSlots: string
  usageStateOk: string
  usageStateCapped: string
  usageStateCooling: string
  usageStateDisabled: string
  usageNoQuota: string
  usageEmpty: string
  creditsUnit: string
  creditsUsed: string
  creditsUsedOfTotal: string
  creditsTotal: string
  creditsExpiringShort: string
  creditsExpiringLabel: string
  creditsUpdated: string
  creditsReset: string
  creditsDetailLink: string
  creditsBuyPackLink: string
  creditsAgentTeamTrial: string
  creditsTokensToday: string
  creditsTokensBalance: string
  creditsUnavailable: string
  creditsNeedSignIn: string
  creditsDock: string
  creditsDockTitle: string
  creditsDockPanelTitle: string
  creditsDockRefresh: string
  creditsDockRefreshing: string
  creditsDockSettings: string
  creditsDockSettingsFailed: string
  creditsDockNoTokens: string
  creditsDockEmpty: string
  creditsDockExpiring: string
  creditsDockUpdated: string
  creditsDockExhausted: string
  creditsDockPerAccountNote: string
  dockProvider: string
  dockModel: string
  dockNoModel: string
  /** 会话状态面板里 CodeArts 分节的标题。 */
  panelSectionLabel: string
  /** 面板里排队中的一行：{position} 当前位、{length} 队列长度。 */
  panelQueue: string
  /** 面板里账号行的积分：{n} 已格式化。 */
  panelCredits: string
  /** 积分没拉到时的占位。 */
  panelCreditsUnknown: string
  panelSignedOut: string
  panelExpired: string
  /** 输入框空白时的行内提示（必须点出「输入消息」）。 */
  placeholderSignedOut: string
  placeholderExpired: string
  /** {position} 排队位次。 */
  placeholderQueued: string
  /** {seconds} 全账号上游冷却的剩余秒数。 */
  placeholderCooling: string
  /** 用户消息操作行里的排队标识与悬浮说明。 */
  userActionQueue: string
  userActionQueueTitle: string
  tabDisplay: string
  displayTitle: string
  displayHint: string
  displayCreditsToggle: string
  displayQueueToggle: string
  displayModelDetailToggle: string
  displayGroupUi: string
  displayGroupBehavior: string
  displayAutoClaimTitle: string
  displayAutoClaimHint: string
  displayAutoClaimToggle: string
  displayAutoClaimLast: string
  displayQueueWaitTitle: string
  displayQueueWaitHint: string
  displayQueueWaitToggle: string
  displayTransportEncryptTitle: string
  displayTransportEncryptHint: string
  displayTransportEncryptToggle: string
  displayKeeperTitle: string
  displayKeeperHint: string
  displayKeeperToggle: string
  displayKeeperRunning: string
  displayKeeperStarting: string
  displayKeeperDown: string
  displayKeeperStop: string
  displayKeeperStopping: string
  displayKeeperStopped: string
  displayKeeperStopFailed: string
  displayKeeperLog: string
  displayNotWritable: string
  displayFailed: string
  displaySettingsEntryTitle: string
  displaySettingsEntryHint: string
  displaySettingsEntryToggle: string
  displaySidebarTitle: string
  displaySidebarHint: string
  displaySidebarToggle: string
  queueDock: string
  queueDockTitle: string
  claimButton: string
  claimButtonDone: string
  claimPending: string
  claimAll: string
  claimHint: string
  /** 知道上游当前活动给多少分时用这条；{amount} 来自福利中心 delivery 的 benefitAmount。 */
  claimHintAmount: string
  claimDone: string
  claimAlready: string
  claimUnavailable: string
  claimFailed: string
  panelBack: string
  panelDesc: string
  /** 卡片右上角跳 GitHub 仓库、顺带求 Star 的胶囊链接文案（GitHub 图标已单独画）。 */
  repoStar: string
  [key: string]: string
}

export const zh: CodeArtsSettingsKey = {
  tabLabel: 'CodeArts',
  tabsLabel: 'CodeArts 设置',
  tabAccounts: '账号 · {n}',
  tabModels: '模型 · {n}/{total}',
  tabUsage: '用量',
  cardTitle: 'DSH CodeArts Connect',
  repoStar: '点个 Star',
  statusSignedIn: '已登录',
  statusSignedOut: '未登录',
  statusExpired: '凭证已过期',
  descSignedIn: '凭证已就绪，勾选的模型会出现在模型选择器里。',
  descSignedOut: '用华为云账号登录，或在下方填写 AK/SK（本地保存）；两者可同时启用。',
  statusLoading: '加载中…',
  statusUnavailable: '状态读取失败',
  descLoading: '正在读取账号、模型与用量…',
  loadFailed: '读不到插件状态（{message}）',
  retry: '重试',
  storedMeta: '{label} · 存于 {time}',
  storedMetaNoLabel: '存于 {time}',
  refresh: '刷新',
  clearToken: '清除全部凭据',
  clearTokenHint: '会把本机保存的所有账号凭据删掉，之后需要重新登录。',
  accountMore: '更多操作',
  tokenLabel: 'cloud_dragon_token',
  tokenPlaceholder: '粘贴从 CodeArts 网页/桌面端拿到的 token……',
  labelLabel: '备注（可选）',
  labelPlaceholder: '例如账号昵称，便于区分',
  saveToken: '保存 token',
  expiredHint: '凭证已过期，请重新登录以继续使用；已勾选的模型设置会保留。',
  accountsTitle: '账号',
  accountRemove: '删除',
  accountRelogin: '重新登录',
  reloginPending: '登录中…',
  reloginOtherAccount: '你登录的是另一个账号，已作为新账号添加；原账号保持不变。',
  addAccount: '添加账号',
  pasteTokenAdd: '粘贴 Token 添加',
  accountsRotateHint: '已存多个账号：请求会自动轮转，某个账号忙时改用下一个，不用干等。',
  accountNeedsSignIn: '需重新登录',
  accountNoKey: '无 AK/SK',
  accountStored: '获取于 {time}',
  accountExpires: '{time} 过期',
  accountExpired: '已于 {time} 过期',
  modelsTitle: '可选模型',
  optionalModelsHint: '仅勾选的模型会出现在模型选择器里。',
  optionalModelsAllHint: '所有模型默认都出现在选择器里；取消勾选不想用的即可。',
  selectedCount: '已选 {n} / {total}',
  selectAll: '全选',
  benefit: '福利',
  benefitBlocked: '福利今日不可用',
  benefitBlockedHint: '{n} 个福利模型今天被上游判定没有权益（活动领完或渠道未开），发出去会直接报 benefit not found。',
  modelImages: '识图',
  modelInvoked: '已用 {n} 次',
  modelOffPeakDiscount: '存在分时段优惠（不代表当前生效）',
  modelBusyNow: '排队中',
  modelError: '异常',
  testModel: '测试',
  testingModel: '测试中…',
  testOk: '通过',
  testFailed: '失败',
  refreshModels: '刷新模型列表',
  refreshing: '刷新中…',
  refreshed: '已刷新：{n} 个模型，其中 {benefit} 个走福利路由',
  refreshStale: '上游没回应，仍是旧名单（{n} 个模型）',
  refreshFailed: '刷新失败：{message}',
  saveModels: '保存模型选择',
  saving: '保存中…',
  saved: '已保存',
  signIn: '使用华为云账号登录',
  signingIn: '登录中…（请在浏览器完成授权）',
  openManually: '若未自动打开，请手动访问：',
  manualToken: '手动粘贴 token（降级）',
  akskLogin: '使用 AK/SK 登录（本地保存）',
  akskToolbarAdd: '填写 AK/SK',
  akskAccessKeyLabel: 'Access Key (AK)',
  akskAccessKeyPlaceholder: '华为云 Access Key Id',
  akskSecretKeyLabel: 'Secret Key (SK)',
  akskSecretKeyPlaceholder: '华为云 Secret Access Key',
  akskSecurityTokenLabel: 'Security Token（可选）',
  akskSecurityTokenPlaceholder: '临时 AK/SK 才需要填写',
  akskSave: '保存 AK/SK',
  akskClear: '清除 AK/SK',
  akskActiveHint: '当前使用本地保存的 AK/SK（OAuth 账号已暂停或未启用）。',
  akskInactiveHint: '本地已保存 AK/SK（{ak}），已作为独立账号参与轮转；OAuth 与它可同时启用。',
  akskTag: 'AK/SK',
  akskClaimHint: 'AK/SK 模式下暂不支持每日签到领取（需要 OAuth 登录态）。',
  loginFailed: '登录失败，请重试',
  remoteCallbackHint: '远程部署？浏览器打不开服务器上的回调地址时，把地址栏里的完整回调地址粘贴到这里。',
  remoteCallbackLabel: '回调地址',
  remoteCallbackPlaceholder: 'http://127.0.0.1:xxxxx/oauth/callback?code=…',
  remoteCallbackSubmit: '提交回调地址',
  remoteCallbackSubmitted: '已提交，正在换取 token…',
  remoteCallbackFailed: '提交失败：{message}',
  modelsLoading: '模型勾选区加载中…（若长期不出现，请确认已登录且 DSH 已完全重启）',
  usageTitle: '本机用量',
  usageToday: '今日',
  usageRange: '今日 {today} 条 · 近 30 天 {last30} 条',
  usageStatTokens: '今日 token',
  usageStatIn: '输入 {n}',
  usageStatThinking: '思考 {n}',
  usageTipInput: '输入',
  usageTipOutput: '输出',
  usageTipReasoning: '思考',
  usageTipCached: '缓存命中',
  usageTipNoCache: '上游未下发',
  usageTipRequests: '请求',
  usageTipHit: '命中率',
  usageStatHit: '缓存命中',
  usageStatRequests: '今日请求',
  usageStatFailures: '今日失败率',
  usageStatFailureCount: '失败 {n} 次',
  usageStatLatency: '首字 P95',
  usageStatLatencyDetail: 'P50 {p50} ms · {n} 次',
  usageStatLatencyEmpty: '还没有成功请求',
  modelSpec: '{context} 上下文 · {output} 输出',
  modelSpecTitle: '上游返回的上下文窗口 {context} token，最大输出 {output} token',
  modelWindowLabel: '设置 {model} 的上下文窗口',
  modelWindowTitle: '上下文窗口：上游标称 {value} token。点击可拖动滑块或直接输入',
  modelWindowHeading: '上下文窗口',
  modelWindowFollow: '跟随上游',
  modelWindowHint: '上游标称 {value}。拖动立即生效；输入后按回车或收起弹层生效；清空或填回标称值 = 跟随上游',
  modelOutputLabel: '设置 {model} 的输出上限',
  modelOutputHeading: '输出上限',
  modelOutputHint: '上游声明 {value}。拖动立即生效；输入后按回车或收起弹层生效；清空或填回声明值 = 跟随上游',
  concurrencyLabel: '并发',
  concurrencyLess: '减少并发',
  concurrencyMore: '增加并发',
  concurrencyHint: '这个账号的并发上限 —— 上游个人免费版 3 个会话、企业版 5 个；留 1 个给网页端，所以个人建议 2、企业建议 5。点一下立即生效，只影响这个号。',
  concurrencyShortHint: '并发上限按账号独立设置；个人 3 / 企业 5 个会话，留 1 个给网页端。',
  accountPaused: '已暂停',
  accountPinned: '已置顶',
  accountEnabled: '启用',
  accountPin: '置顶',
  accountUnpin: '取消置顶',
  accountToday: '今日 {n} 次 · 失败 {failed}',
  doctorTitle: '体检',
  doctorHint: '只查本机状态（版本、凭证、目录、账本、pi-ai 兼容），不联网、不改任何东西。',
  doctorRun: '开始体检',
  doctorRunning: '检查中…',
  doctorFailed: '体检失败：{message}',
  doctorCheckAccount: '账号',
  doctorCheckRuntime: '运行环境',
  doctorCheckAccounts: '账号数量',
  doctorCheckModels: '模型目录',
  doctorCheckUsage: '用量账本',
  doctorCheckPiAi: 'pi-ai 兼容',
  doctorHintNoAccount: '还没有账号：先添加一个，或用 token 手动接入。',
  doctorHintAccountStale: '有账号需要重新登录。',
  doctorHintAccountNoKey: '有账号缺少签名私钥，无法自动续期。',
  doctorHintAccountExpired: '有账号凭证已过期：重新登录即可续上。',
  doctorHintEmptyCatalog: '模型目录为空：点「重拉目录」或检查上游连通性。',
  doctorHintUsageMissing: '用量账本没有接上：重启宿主后再看。',
  doctorHintDshHome: '没有设置 DSH_HOME：凭证和账本会写到默认位置。',
  doctorHintPiAi: '宿主口的 pi-ai 版本与插件预期不一致，可能影响流式解析。',
  doctorHintOther: '未知提示：{id}',
  usageRequests: '{n} 次请求',
  usageTrendWeek: '本月 · 每日 token',
  usageTrendHour: '今天 · 逐小时 token',
  usageTrendHint: '悬停格子看那一格明细',
  usageTrendHourEmpty: '今天还没有逐小时数据（启用前的小时不回填）',
  usageHeatWeekdays: '一 二 三 四 五 六 日',
  usageHeatLess: '少',
  usageHeatMore: '多',
  usageByAccount: '今日按账号',
  usageRequestCount: '{n} 条',
  usageTokens: '输入 {prompt} · 输出 {completion}',
  usageCompact: '入 {prompt} · 出 {completion}',
  usageCacheHit: '命中 {pct}%',
  usageAllTime: '累计（{days} 天）',
  usageByModel: '今日按模型',
  usageSlots: '会话槽位',
  usageStateOk: '可用',
  usageStateCapped: '撞上限，优先避开',
  usageStateCooling: '冷却中',
  usageStateDisabled: '已停用',
  usageNoQuota: '这里是本机经插件发出的请求统计（不等于账号总额度）；官方用量明细见',
  usageEmpty: '还没有记录：发一条消息就会开始累计。',
  creditsUnit: '积分',
  creditsUsed: '已用 {used}',
  creditsUsedOfTotal: '已用 {used} / {total}',
  creditsTotal: '总额度 {total}',
  creditsExpiringShort: '即将到期 {expiring}',
  creditsExpiringLabel: '即将到期',
  creditsUpdated: '{time} 更新',
  creditsReset: '额度重置 {date}',
  creditsDetailLink: '查看积分明细 →',
  creditsBuyPackLink: '购买积分包 →',
  creditsAgentTeamTrial: '智能体团队试用剩 {left}/{total} 天',
  creditsTokensToday: '今日 token {used} / {limit}',
  creditsTokensBalance: '余额 {balance}',
  creditsUnavailable: '积分不可用：{message}',
  creditsNeedSignIn: '这个账号需要重新登录',
  creditsDock: '积分 {remain}',
  creditsDockTitle: 'CodeArts 剩余积分 {remain} / {total}',
  creditsDockPanelTitle: 'CodeArts 积分',
  creditsDockRefresh: '刷新积分',
  creditsDockRefreshing: '刷新中…',
  creditsDockSettings: '设置',
  creditsDockSettingsFailed: '打不开设置面板，请从「设置 → CodeArts」进入。',
  creditsDockNoTokens: '今天还没有经插件发出的请求',
  creditsDockEmpty: '暂时没有积分数据',
  creditsDockExpiring: '{account}：{expiring} 积分将在本周期结束时作废',
  creditsDockUpdated: '最近刷新 {time}',
  creditsDockExhausted: '已耗尽',
  creditsDockPerAccountNote: '积分按账号独立计算、不能跨号挪用；底部合计是所有号的总和。',
  dockProvider: 'Provider {provider}',
  dockModel: 'Model {model}',
  dockNoModel: '未选择模型',
  panelSectionLabel: 'CodeArts',
  panelQueue: '排队中 · 第 {position} 位（共 {length}）',
  panelCredits: '积分 {n}',
  panelCreditsUnknown: '积分 —',
  panelSignedOut: '未登录',
  panelExpired: '登录已过期',
  placeholderSignedOut: '输入消息（CodeArts 尚未登录）',
  placeholderExpired: '输入消息（CodeArts 登录已过期）',
  placeholderQueued: '输入消息（CodeArts 排队第 {position} 位）',
  placeholderCooling: '输入消息（上游限流，约 {seconds} 秒后重试）',
  userActionQueue: 'CodeArts 排队第 {position} 位',
  userActionQueueTitle: '点击查看 CodeArts 各账号剩余积分',
  tabDisplay: '显示',
  displayTitle: '输入框两侧显示',
  displayHint: '这几项只管输入框上下那两行显示什么，不影响任何请求。`Provider CodeArts` 是插件的身份标识，一直显示，不受开关控制；「显示模型与倍率」只收掉它右边那段（模型名、倍率、排队）。底部那条每 60 秒读一次设置，所以关掉最多要等一分钟才见效。',
  displayCreditsToggle: '在输入框工具行显示剩余积分（点开可看各账号明细）',
  displayQueueToggle: '显示上游排队位置',
  displayModelDetailToggle: '显示模型与倍率（Provider CodeArts 不受影响，始终显示）',
  displayGroupUi: '界面显示',
  displayGroupBehavior: '后台行为',
  displayAutoClaimTitle: '每日签到积分',
  displayAutoClaimHint: '打开后，DSH 启动约 30 秒会自动把每个已登录账号的每日签到积分领一遍；之后每跨过本机零点会自动再领一轮（宿主常驻不重启也会领）。没领到会隔 30 分钟再试，最多 3 次。上游按天去重，重复领取不会出错。最近一次自动领取的结果会显示在下面。注意：这个功能只在 DSH 运行时生效，关掉 DSH 后不会替你领。',
  displayAutoClaimToggle: '自动领取每日签到积分（默认关闭）',
  displayAutoClaimLast: '上次自动领取：{time} · {result}',
  displayQueueWaitTitle: '排队等待',
  displayQueueWaitHint: '上游在高峰期会回「当前请求量较大，您排在第 N 位」。打开这一项后，插件不再直接报错，而是提前打开回复流、每 20 秒发一个空帧保住连接，一直轮询到轮到再继续（最长 15 分钟）。代价：等待期间界面上已经开始「回复」，而且这一条请求会一直占着；想立刻做别的事可以点「停止生成」。默认关闭，因为这是让你自己决定要不要等。',
  displayQueueWaitToggle: '排队时一直等到轮到（最长 15 分钟，默认关闭）',
  displayTransportEncryptTitle: '传输加密（SM4-GCM）',
  displayTransportEncryptHint: '按 CodeArts CLI 26.12.8.5 的协议协商 P-256 会话密钥，使用 SM4-GCM 加密聊天请求体并解密响应流；OpenAI 与 Anthropic 两条协议共用这一开关。默认关闭。开启后采用 fail-closed：协商、加密或解密失败会直接报错，不会把聊天内容改发明文；普通网络错误也不会自动重放请求。',
  displayTransportEncryptToggle: '开启 SM4-GCM 传输加密（默认关闭）',
  displayKeeperTitle: '常驻保活（DSH 关掉后仍续登录）',
  displayKeeperHint: '上游给的登录凭证只活 2 小时，但要靠它换新的登录凭证（refresh token），那个能活 30 天。打开这一项后，DSH 会在系统里另起一个独立的后台进程，每 20 分钟替你续一次——所以哪怕 DSH 关着、好几天不开，回来也不用重新登录。这个进程不随 DSH 退出，要用下面的「结束」按钮手动停。默认关闭：不经你同意就在系统里留一个常驻进程不合适。',
  displayKeeperToggle: '开启常驻保活进程（默认关闭）',
  displayKeeperRunning: '后台进程运行中 · PID {pid} · 最近心跳 {time}',
  displayKeeperStarting: '后台进程正在启动……稍等几秒刷新这一页。',
  displayKeeperDown: '后台进程没有在跑（可能被你结束、为更新让路或启动失败）。{message}',
  displayKeeperStop: '结束进程',
  displayKeeperStopping: '正在结束……',
  displayKeeperStopped: '后台进程已结束，保活开关已同时关闭。',
  displayKeeperStopFailed: '结束失败：{message}',
  displayKeeperLog: '进程日志：{path}',
  displayNotWritable: '这个宿主没给插件开配置存储，开关只能看不能改。',
  displayFailed: '保存失败：{message}',
  displaySettingsEntryTitle: '设置左侧入口',
  displaySettingsEntryHint: '勾上以后，DSH 设置左侧那一列里会多一项 CodeArts，点开就是当前这一页。默认勾上：插件自带的配置页本来挂在「内置插件」的详情页里，第一次用的人基本找不到。不想要可以在这里关掉，关掉后仍可从「内置插件 → dsh-codearts」进入。改完立刻生效。',
  displaySettingsEntryToggle: '在设置左侧导航显示 CodeArts',
  displaySidebarTitle: '侧边栏图标',
  displaySidebarHint: '勾上以后，DSH 左侧那一列图标里会多一个 CodeArts，点它直接在中间列打开当前这一页，不必每次都绕进设置。默认不勾：这列图标是全宿主共用的，每个插件都来占一格很快就挤满了。改完立刻生效，没有保存步骤。',
  displaySidebarToggle: '在侧边栏图标列显示 CodeArts',
  queueDock: '排队第 {position} 位',
  queueDockTitle: '上游排队：{model} · 第 {position} 位 / 共 {length} 条',
  claimButton: '签到领积分',
  claimButtonDone: '今日已领',
  claimPending: '领取中…',
  claimAll: '全部账号领取',
  claimHint: '每天可领一次签到积分。',
  claimHintAmount: '每天领一次 {amount} 积分。',
  claimDone: '已领取 {amount} 积分',
  claimAlready: '今日已领，明天再来',
  claimUnavailable: '这个账号当前没有可领的签到活动',
  claimFailed: '领取失败：{message}',
  panelBack: '返回对话',
  panelDesc: '账号、模型开关与用量都在这一页里管，和设置 → 插件里那张卡片是同一份状态。',
}

export const en: CodeArtsSettingsKey = {
  tabLabel: 'CodeArts',
  tabsLabel: 'CodeArts settings',
  tabAccounts: 'Accounts · {n}',
  tabModels: 'Models · {n}/{total}',
  tabUsage: 'Usage',
  cardTitle: 'DSH CodeArts Connect',
  repoStar: 'Star',
  statusSignedIn: 'Signed in',
  statusSignedOut: 'Not signed in',
  statusExpired: 'Credential expired',
  descSignedIn: 'Credential is ready. Checked models show up in the model picker.',
  descSignedOut: 'Sign in with your Huawei Cloud account, or enter an AK/SK below (saved locally); both can be enabled together.',
  statusLoading: 'Loading…',
  statusUnavailable: 'Status unavailable',
  descLoading: 'Reading accounts, models and usage…',
  loadFailed: 'Could not read plugin status ({message})',
  retry: 'Retry',
  storedMeta: '{label} · stored {time}',
  storedMetaNoLabel: 'stored {time}',
  refresh: 'Refresh',
  clearToken: 'Clear all credentials',
  clearTokenHint: 'Deletes every credential stored on this machine; you will need to sign in again.',
  accountMore: 'More actions',
  tokenLabel: 'cloud_dragon_token',
  tokenPlaceholder: 'Paste the token taken from the CodeArts web/desktop client……',
  labelLabel: 'Label (optional)',
  labelPlaceholder: 'e.g. account nickname',
  saveToken: 'Save token',
  expiredHint: 'Your credential has expired. Sign in again to continue; your model selection is kept.',
  accountsTitle: 'Accounts',
  accountRemove: 'Remove',
  accountRelogin: 'Sign in again',
  reloginPending: 'Signing in…',
  reloginOtherAccount: 'That was a different account, so it was added as a new one; the original stayed unchanged.',
  addAccount: 'Add account',
  pasteTokenAdd: 'Paste a token',
  accountsRotateHint: 'Multiple accounts stored: requests rotate automatically, so a busy account hands over to the next one instead of making you wait.',
  accountNeedsSignIn: 'Needs sign-in',
  accountNoKey: 'No AK/SK',
  accountStored: 'stored {time}',
  accountExpires: 'expires {time}',
  accountExpired: 'expired {time}',
  modelsTitle: 'Models',
  optionalModelsHint: 'Only checked models appear in the model picker.',
  optionalModelsAllHint: 'All models show in the picker by default; uncheck the ones you don’t want.',
  selectedCount: '{n} of {total} selected',
  selectAll: 'Select all',
  benefit: 'Benefit',
  benefitBlocked: 'Benefit unavailable today',
  benefitBlockedHint: '{n} benefit model(s) were told they have no entitlement today (campaign exhausted or channel not opened); sending to them fails with benefit not found.',
  modelImages: 'Images',
  modelInvoked: '{n} used',
  modelOffPeakDiscount: 'Off-peak discount available (not necessarily active now)',
  modelBusyNow: 'Queued',
  modelError: 'Unavailable',
  testModel: 'Test',
  testingModel: 'Testing…',
  testOk: 'Passed',
  testFailed: 'Failed',
  refreshModels: 'Refresh models',
  refreshing: 'Refreshing…',
  refreshed: 'Refreshed: {n} models, {benefit} on the benefit route',
  refreshStale: 'Upstream did not answer; still showing the old {n} models',
  refreshFailed: 'Refresh failed: {message}',
  saveModels: 'Save selection',
  saving: 'Saving…',
  saved: 'Saved',
  signIn: 'Sign in with Huawei Cloud',
  signingIn: 'Signing in… (finish authorization in your browser)',
  openManually: 'If it did not open automatically, visit:',
  manualToken: 'Paste token manually (fallback)',
  akskLogin: 'Use AK/SK sign-in (saved locally)',
  akskToolbarAdd: 'Enter AK/SK',
  akskAccessKeyLabel: 'Access Key (AK)',
  akskAccessKeyPlaceholder: 'Huawei Cloud Access Key Id',
  akskSecretKeyLabel: 'Secret Key (SK)',
  akskSecretKeyPlaceholder: 'Huawei Cloud Secret Access Key',
  akskSecurityTokenLabel: 'Security Token (optional)',
  akskSecurityTokenPlaceholder: 'Only needed for temporary AK/SK',
  akskSave: 'Save AK/SK',
  akskClear: 'Clear AK/SK',
  akskActiveHint: 'Using the locally saved AK/SK (the OAuth account is paused or not enabled).',
  akskInactiveHint: 'Local AK/SK ({ak}) is saved and participates in rotation as its own account; OAuth and AK/SK can be enabled together.',
  akskTag: 'AK/SK',
  akskClaimHint: 'Daily check-in claims are unavailable in AK/SK mode (an OAuth session is required).',
  loginFailed: 'Sign-in failed, please retry',
  remoteCallbackHint: 'Remote deployment? If the browser cannot reach the callback on the server, paste the full callback URL from its address bar here.',
  remoteCallbackLabel: 'Callback URL',
  remoteCallbackPlaceholder: 'http://127.0.0.1:xxxxx/oauth/callback?code=…',
  remoteCallbackSubmit: 'Submit callback URL',
  remoteCallbackSubmitted: 'Submitted; exchanging token…',
  remoteCallbackFailed: 'Submit failed: {message}',
  modelsLoading: 'Loading model selection… (if it never appears, make sure you are signed in and DSH was fully restarted)',
  usageTitle: 'Local usage',
  usageToday: 'Today',
  usageRange: 'Today {today} · last 30 days {last30}',
  usageStatTokens: 'Today tokens',
  usageStatIn: 'in {n}',
  usageStatThinking: 'thinking {n}',
  usageTipInput: 'Input',
  usageTipOutput: 'Output',
  usageTipReasoning: 'Reasoning',
  usageTipCached: 'Cached',
  usageTipNoCache: 'not reported',
  usageTipRequests: 'Requests',
  usageTipHit: 'Hit rate',
  usageStatHit: 'Cache hit',
  usageStatRequests: 'Today requests',
  usageStatFailures: 'Failure rate today',
  usageStatFailureCount: '{n} failed',
  usageStatLatency: 'First token P95',
  usageStatLatencyDetail: 'P50 {p50} ms · {n} samples',
  usageStatLatencyEmpty: 'No successful request yet',
  modelSpec: '{context} ctx · {output} out',
  modelSpecTitle: 'Context window {context} tokens, max output {output} tokens reported upstream',
  modelWindowLabel: 'Set the context window for {model}',
  modelWindowTitle: 'Context window: upstream reports {value} tokens. Click to drag the slider or type a value',
  modelWindowHeading: 'Context window',
  modelWindowFollow: 'Follow upstream',
  modelWindowHint: 'Upstream reports {value}. Dragging applies immediately; typed values apply on Enter or when the popover closes; clear the field or type the upstream value to follow it',
  modelOutputLabel: 'Set the output limit for {model}',
  modelOutputHeading: 'Output limit',
  modelOutputHint: 'Upstream declares {value}. Dragging applies immediately; typed values apply on Enter or when the popover closes; clear the field or type the declared value to follow it',
  concurrencyLabel: 'Concurrency',
  concurrencyLess: 'Decrease concurrency',
  concurrencyMore: 'Increase concurrency',
  concurrencyHint: 'Concurrency cap for this account — upstream allows 3 sessions on the free tier and 5 on enterprise; keep 1 for the web console (2 for personal, 5 for enterprise). Clicking applies immediately and only affects this account.',
  concurrencyShortHint: 'Concurrency is per account; the free tier allows 3 sessions, enterprise 5 — keep 1 for the web console.',
  accountPaused: 'Paused',
  accountPinned: 'Pinned',
  accountEnabled: 'Enabled',
  accountPin: 'Pin',
  accountUnpin: 'Unpin',
  accountToday: 'Today {n} · {failed} failed',
  doctorTitle: 'Health check',
  doctorHint: 'Local checks only (version, credentials, catalog, ledger, pi-ai compat). No network, changes nothing.',
  doctorRun: 'Run check',
  doctorRunning: 'Checking…',
  doctorFailed: 'Health check failed: {message}',
  doctorCheckAccount: 'Account',
  doctorCheckRuntime: 'Runtime',
  doctorCheckAccounts: 'Account count',
  doctorCheckModels: 'Model catalog',
  doctorCheckUsage: 'Usage ledger',
  doctorCheckPiAi: 'pi-ai compat',
  doctorHintNoAccount: 'No account yet: sign in or paste a token first.',
  doctorHintAccountStale: 'An account needs to sign in again.',
  doctorHintAccountNoKey: 'An account has no signing key and cannot refresh automatically.',
  doctorHintAccountExpired: 'An account credential has expired: sign in again to renew it.',
  doctorHintEmptyCatalog: 'Model catalog is empty: refresh it or check upstream connectivity.',
  doctorHintUsageMissing: 'Usage ledger is not wired: restart the host and retry.',
  doctorHintDshHome: 'DSH_HOME is not set: credentials and ledger fall back to the default location.',
  doctorHintPiAi: 'Host pi-ai version differs from what the plugin expects; streaming parsing may be affected.',
  doctorHintOther: 'Unknown hint: {id}',
  usageRequests: '{n} request(s)',
  usageTrendWeek: 'This month · tokens per day',
  usageTrendHour: 'Today · tokens by hour',
  usageTrendHint: 'Hover a cell for that day',
  usageTrendHourEmpty: 'No hourly data yet today (hours before this feature are not backfilled)',
  usageHeatWeekdays: 'Mo Tu We Th Fr Sa Su',
  usageHeatLess: 'Less',
  usageHeatMore: 'More',
  usageByAccount: 'Today by account',
  usageRequestCount: '{n} reqs',
  usageTokens: 'in {prompt} · out {completion}',
  usageCompact: 'in {prompt} · out {completion}',
  usageCacheHit: '{pct}% cached',
  usageAllTime: 'All time ({days} days)',
  usageByModel: 'Today by model',
  usageSlots: 'Session slots',
  usageStateOk: 'Ready',
  usageStateCapped: 'Cap hit, avoiding',
  usageStateCooling: 'Cooling down',
  usageStateDisabled: 'Disabled',
  usageNoQuota: 'Counts the requests this machine sent through the plugin (not the account balance). Official usage:',
  usageEmpty: 'Nothing recorded yet: send a message to start counting.',
  creditsUnit: 'credits',
  creditsUsed: '{used} used',
  creditsUsedOfTotal: '{used} of {total} used',
  creditsTotal: '{total} total',
  creditsExpiringShort: '{expiring} expiring',
  creditsExpiringLabel: 'Expiring',
  creditsUpdated: 'updated {time}',
  creditsReset: 'Quota resets {date}',
  creditsDetailLink: 'View credit details →',
  creditsBuyPackLink: 'Buy credit pack →',
  creditsAgentTeamTrial: 'Agent team trial {left}/{total} days left',
  creditsTokensToday: 'Today {used} / {limit} tokens',
  creditsTokensBalance: '{balance} left',
  creditsUnavailable: 'Credits unavailable: {message}',
  creditsNeedSignIn: 'This account needs signing in again',
  creditsDock: 'Credits {remain}',
  creditsDockTitle: 'CodeArts credits left {remain} / {total}',
  creditsDockPanelTitle: 'CodeArts credits',
  creditsDockRefresh: 'Refresh credits',
  creditsDockRefreshing: 'Refreshing…',
  creditsDockSettings: 'Settings',
  creditsDockSettingsFailed: 'Could not open Settings. Open Settings → CodeArts instead.',
  creditsDockNoTokens: 'No requests through the plugin today yet',
  creditsDockEmpty: 'No credit data yet',
  creditsDockExpiring: '{account}: {expiring} credits expire when this cycle ends',
  creditsDockUpdated: 'Last updated {time}',
  creditsDockExhausted: 'Exhausted',
  creditsDockPerAccountNote: 'Credits are counted per account and cannot be pooled; the dock total is just the sum of every account.',
  dockProvider: 'Provider {provider}',
  dockModel: 'Model {model}',
  dockNoModel: 'No model selected',
  panelSectionLabel: 'CodeArts',
  panelQueue: 'Queued · position {position} of {length}',
  panelCredits: 'Credits {n}',
  panelCreditsUnknown: 'Credits —',
  panelSignedOut: 'Not signed in',
  panelExpired: 'Sign-in expired',
  placeholderSignedOut: 'Message (CodeArts is not signed in)',
  placeholderExpired: 'Message (CodeArts sign-in expired)',
  placeholderQueued: 'Message (CodeArts queued at position {position})',
  placeholderCooling: 'Message (upstream rate limited — retry in ~{seconds}s)',
  userActionQueue: 'CodeArts queued at {position}',
  userActionQueueTitle: 'View remaining credits for each CodeArts account',
  tabDisplay: 'Display',
  displayTitle: 'Around the chat input box',
  displayHint: 'These only change what the two lines around the input box show; nothing here touches a request. "Provider CodeArts" identifies the plugin and always shows. "Model and rate" hides only the part to its right (model name, rate, queue). The bar re-reads settings every 60 seconds, so a change can take up to a minute.',
  displayCreditsToggle: 'Show remaining credits in the composer tool row (click for per-account details)',
  displayQueueToggle: 'Show the upstream queue position',
  displayModelDetailToggle: 'Show the model and rate (Provider CodeArts is not affected and always shows)',
  displayGroupUi: 'Interface',
  displayGroupBehavior: 'Background tasks',
  displayAutoClaimTitle: 'Daily sign-in credits',
  displayAutoClaimHint: 'When on, about 30 seconds after DSH starts the plugin claims the daily sign-in credits for every signed-in account, and claims again after each local midnight (even if DSH never restarts); if nothing was claimed it retries after 30 minutes, up to 3 times. Upstream deduplicates by day, so claiming twice is harmless. The latest auto-claim result is shown below. Note: this only runs while DSH is running — it cannot claim for you once DSH is closed.',
  displayAutoClaimToggle: 'Claim daily sign-in credits automatically (off by default)',
  displayAutoClaimLast: 'Last auto-claim: {time} · {result}',
  displayQueueWaitTitle: 'Queue waiting',
  displayQueueWaitHint: 'At peak times upstream answers "the request volume is high, you are #N in the queue". With this on, the plugin stops failing immediately: it opens the reply stream early and sends an empty frame every 20 seconds to keep the connection alive, polling until your turn (up to 15 minutes). The trade-off: the UI already looks like an answer in progress, and the request stays occupied — press "Stop generating" if you need to do something else. Off by default, because whether to wait is your call.',
  displayQueueWaitToggle: 'Wait for your turn when queued (up to 15 minutes, off by default)',
  displayTransportEncryptTitle: 'Transport encryption (SM4-GCM)',
  displayTransportEncryptHint: 'Negotiates a P-256 session key with the CodeArts CLI 26.12.8.5 protocol, encrypts chat request bodies with SM4-GCM and decrypts the response stream; the same switch applies to both OpenAI and Anthropic paths. Off by default. When enabled this is fail-closed: negotiation, encryption or decryption failures return an error instead of sending chat content as plaintext, and ordinary network failures do not automatically replay the request.',
  displayTransportEncryptToggle: 'Enable SM4-GCM transport encryption (off by default)',
  displayKeeperTitle: 'Keep-alive process (stays signed in while DSH is closed)',
  displayKeeperHint: 'The login token upstream hands out only lives 2 hours, but the refresh token behind it lives 30 days. With this on, DSH starts a separate background process that refreshes the credential every 20 minutes — so even after DSH has been closed for days, you come back without signing in again. That process outlives DSH; stop it with the button below. Off by default: leaving a resident process on your machine without asking is not something a plugin should do.',
  displayKeeperToggle: 'Run the keep-alive background process (off by default)',
  displayKeeperRunning: 'Background process running · PID {pid} · last heartbeat {time}',
  displayKeeperStarting: 'The background process is starting… refresh this page in a few seconds.',
  displayKeeperDown: 'The background process is not running (stopped by you, stepped aside for an update, or it failed to start). {message}',
  displayKeeperStop: 'Stop process',
  displayKeeperStopping: 'Stopping…',
  displayKeeperStopped: 'Background process stopped and the keep-alive switch turned off.',
  displayKeeperStopFailed: 'Failed to stop: {message}',
  displayKeeperLog: 'Process log: {path}',
  displayNotWritable: 'This host gives the plugin nowhere to persist settings, so the switches are read-only.',
  displayFailed: 'Failed to save: {message}',
  displaySettingsEntryTitle: 'Settings entry',
  displaySettingsEntryHint: 'Once checked, a CodeArts item joins the left navigation of DSH Settings and opens this very page. On by default: the plugin-owned page otherwise lives inside the Built-in plugins detail page, which first-time users rarely find. Uncheck to hide it — the page stays reachable from Built-in plugins → dsh-codearts. Takes effect immediately.',
  displaySettingsEntryToggle: 'Show CodeArts in the Settings navigation',
  displaySidebarTitle: 'Sidebar icon',
  displaySidebarHint: 'Once checked, a CodeArts icon joins the icon column on the left of DSH and opens this very page in the middle column, so you do not have to go through Settings each time. Off by default: that column is shared by the whole host, and it fills up quickly if every plugin claims a slot. Takes effect immediately — there is nothing to save.',
  displaySidebarToggle: 'Show CodeArts in the sidebar icon column',
  queueDock: 'Queued #{position}',
  queueDockTitle: 'Upstream queue: {model} · position {position} of {length}',
  claimButton: 'Claim daily credits',
  claimButtonDone: 'Claimed today',
  claimPending: 'Claiming…',
  claimAll: 'Claim for all accounts',
  claimHint: 'Claim your check-in credits once a day.',
  claimHintAmount: 'Claim {amount} credits once a day.',
  claimDone: 'Claimed {amount} credits',
  claimAlready: 'Already claimed today — come back tomorrow',
  claimUnavailable: 'No check-in campaign available for this account',
  claimFailed: 'Claim failed: {message}',
  panelBack: 'Back to chat',
  panelDesc: 'Manage accounts, model switches and usage here — same state as the card under Settings → Plugins.',
}
