# DSH CodeArts Connect

[English](./README.en.md) | 中文

把华为云 CodeArts 接入 DeepSeek Harness（DSH），实现在 DSH 对话窗口里直接使用 CodeArts 提供的模型（GLM-5.2、盘古、Qwen、DeepSeek 等）。

## 功能

- **账号登录**：在设置卡片里点一次「使用华为云账号登录」，浏览器完成授权后凭证自动落盘，无需手工填写密钥。
- **AK/SK 登录（界面输入）**：在卡片里填写华为云 AK/SK（可选临时 Security Token 与备注），本地 0600 落盘；**与 OAuth 账号共存**，两者各自有启用开关。OAuth 账号关闭后 AK/SK 自动参与轮转，两个都开启时则一起使用。不读取环境变量或 shell profile。
- **Anthropic Messages 协议兼容**：内部 loopback shim 同时提供 `POST /anthropic/v1/messages`（流式/非流式），pi-ai adapter 默认走 `anthropic-messages`（配置 `apiProtocol` 可回退 `openai-completions`）；thinking/tool_choice、视觉回落（`visionModel`）、未知模型映射（`anthropicModel`）等协议细节对齐 `opencode-codearts` 的实测行为。
- **SM4-GCM 传输加密（可选，默认关闭）**：卡片「显示」页新增开关，OpenAI 与 Anthropic 两条协议共用。打开后聊天请求先协商 P-256 会话密钥（`/api/v1/security/key-exchange`），请求体与响应流用 SM4-GCM 加解密；协商/加密失败自动回退签名明文，不影响可用性。
- **参考项目对齐（opencode-codearts v1.3.5 / CLI 26.12.8.5）**：风控追踪头版本同步为 CLI 26.12.8.5；`ModelArts.81101/81114` 模型级限流归一化为可重试的 429 `codearts_upstream_rate_limit`（带 `Retry-After`）；模型原始记录中的 `model_mode` 等字段继续原样保留；新增 `glm-5.4` 参数表与显示名映射。
- **自动续期**：凭证过期前自动续期；续期失败会在卡片上提示重新登录，不会静默使用失效凭证。
- **多账号轮转**：可以存多个账号（在卡片上再登录一次即可添加）。某个账号的会话槽位被占时，
  请求会自动换到下一个账号，不必干等 —— 这是「停止生成后重新提问要等半分钟」的正解。
- **可选模型**：可在设置卡片里勾选要出现在模型选择器中的模型（配置项 `enabledModels`）。未勾选的模型只是不再被推荐，已经选定它的会话仍可继续使用；不勾选等同于提供全部模型。
- **模型清单自动发现**：启动后与每小时各拉一次账号真实可用的模型（内置 / 限时福利 / agent-center 三路合并），失败时退回内置种子清单。
- **本机用量**：卡片与 `dsh-codearts usage` 展示今日/累计的请求数与输入输出 token（按模型、按账号），以及每个账号的**会话槽位占用**（占用时正好解释了「为什么刚才要等半分钟」）。CodeArts 没有额度接口，这里只统计本机经插件发出的请求，官方额度明细见卡片上的链接。
- **用量走势**：用量页顶部两张图 —— 近 7 天的**缓存命中率**按天一根柱子（分三档配色，掉了就说明系统提示词前缀变了或上下文变长），以及今天按小时的 token 量柱。逐小时口径从本版起才开始记，之前的钟点不回填；旧宿主不返回这两个序列时整块跳过，不会报错。
- **图片输入**：支持视觉的模型可直接在对话里粘贴或拖入图片。
- **侧边栏图标**：可选。在卡片「显示」页勾一下，DSH 左侧图标列里会多一个 CodeArts，点开直接在中间列显示整页版的设置卡片（配置项 `showSidebarPanel`，默认关闭 —— 那一列是全宿主共用的）。
- **降级路径**：无 OAuth 账号时可用卡片里的 AK/SK 表单（本地保存）作为备用登录方式。
- **命令行**：`status` / `models` / `usage` / `identity` / `doctor` / `logout` 六个子命令，便于在无图形界面时检查登录状态、发现模型与查用量。

## 参考项目实测模型参数

对齐 `opencode-codearts v1.3.5`（2026-12-27 更新；基础实测 2026-12-13；产品目录的 `context` / `output` 不等于上游硬限制）。

ModelScope 模型卡按实际 `/v1/model/builtin` 返回的 `model_id` 核对：

| 请求 id | ModelScope 模型卡 | 真实输入上限 | 输出 | 备注 |
| --- | --- | ---: | ---: | --- |
| `GLM-5.2` | [ZhipuAI/GLM-5.2](https://modelscope.cn/models/ZhipuAI/GLM-5.2) | 307,200 | 131,072* | 上游响应 `glm-5.2` |
| `openpangu-2.1-pro` | 无公开模型卡 | 512,000 | 70,000 实测 | 目录标称 65,535 仅为代理口径 |
| `glm-5.3` | [ZhipuAI/GLM-5.3](https://modelscope.cn/models/ZhipuAI/GLM-5.3) | 1,044,480 | 131,072* | |
| `glm-5.4` | [ZhipuAI/GLM-5.4](https://modelscope.cn/models/ZhipuAI/GLM-5.4) | 1,048,576（目录） | 65,536 | 新模型（`model_mode: ultimate`，支持图片） |
| `glm-5.3-flash` | [ZhipuAI/GLM-5.3-Flash](https://modelscope.cn/models/ZhipuAI/GLM-5.3-Flash) | ~1,048,576 | 131,072* | 支持图片 |
| `glm-5.2-sft-harmony` | 无公开模型卡 | 196,608 | 131,072* | 响应 id 为 `glm-5.2-harmony` |
| `deepseek-v4.1-flash-1017` | [deepseek-ai/DeepSeek-V4.1-Flash-1017](https://modelscope.cn/models/deepseek-ai/DeepSeek-V4.1-Flash-1017) | 1,048,576 | 131,072* | 支持图片 |
| `kimi-k3` | [moonshotai/Kimi-K3](https://modelscope.cn/models/moonshotai/Kimi-K3) | 1,048,576 | 131,072* | 支持图片 |
| `kimi-k3.1-pro` | [moonshotai/Kimi-K3.1-Pro](https://modelscope.cn/models/moonshotai/Kimi-K3.1-Pro) | 1,048,576 | 131,072* | 支持图片 |
| `speed`（智速模式） | 无独立模型卡 | 1,048,576 | 131,072* | 实测路由到 `deepseek-v4.1-flash-1017` |

\* 上游参数层接受 `max_tokens=131072`；本插件仍按目录输出上限（65,536 / 65,535）截断，避免触发上游 `InferHub.001001005.400`。

## 安装

详见 [INSTALL.md](./INSTALL.md)。核心是把 `package.json` + `lib/` + `cordis.patch.yml` 放进
`profiles/<profile>/node_modules/dsh-codearts/`，并在 profile 的 `package.json`、
`node_modules/.package-map.json`、`node_modules/.modules.yaml` 登记。

```sh
# 从本仓库构建产物
pnpm install && pnpm run build
node scripts/deploy.mjs [profileDir]     # profileDir 默认 <用户目录>/.dsh/profiles/desktop
```

改代码调试时不必反复重启：见 [DEV.md](./DEV.md)（宿主侧走 `dsh-hmr` 模块热重载，客户端卡片走
`dsh-client-hmr` 自动替换进浏览器）。

## 使用

1. 打开 DSH 设置 → CodeArts 卡片 → 「使用华为云账号登录」；没有华为云账号登录条件时，可在同一卡片展开「使用 AK/SK 登录（本地保存）」填写 AK/SK。
2. 浏览器打开授权页 → 登录华为云账号 → 自动跳回本机回调，凭证写入账号文档；
   AK/SK 写入同一份 0600 凭据文件（`.codearts-accounts.json`），界面只回显掩码 AK。
3. 新建对话，provider 选择 `codearts`，再选一个模型即可开始（默认使用 `anthropic-messages` 协议；需要时可在配置里把 `apiProtocol` 改回 `openai-completions`）。

## 命令行

```sh
dsh plugin --profile <profile> exec dsh-codearts login             # 命令行 OAuth 登录（打印授权地址）
dsh plugin --profile <profile> exec dsh-codearts status [--json]   # 登录状态与种子模型清单
dsh plugin --profile <profile> exec dsh-codearts models [--json]   # 向上游发现当前账号的真实模型
dsh plugin --profile <profile> exec dsh-codearts usage [--json]    # 本机用量账本（非账号额度）
dsh plugin --profile <profile> exec dsh-codearts identity [--fix]  # 查/回填账号稳定身份，合并重复条目
dsh plugin --profile <profile> exec dsh-codearts doctor            # 不涉及密钥的环境诊断
dsh plugin --profile <profile> exec dsh-codearts logout            # 清除本插件保存的凭证
```

`models` 是排查「模型选择器里怎么没有某个模型」的第一手段：它打印上游真实返回的清单
（内置 / 限时福利 / agent-center 三路合并），而不是插件里那份手维护的种子清单。

`usage` 读的是插件自己的账本（`$DSH_HOME/.codearts-usage.json`，按天保留 60 天）——
**不是账号额度**：CodeArts 没有额度接口，官方明细在
`codearts.huaweicloud.com/portal/settings/personal-usage`，卡片上也有这个链接。

`identity` 打印每个已存账号在上游的稳定 `user_id`（同一个 id 出现两次就是重复条目）；
加 `--fix` 会把它们合并到稳定键上，顺带补上 `user_name` / `domain_id`。

`doctor` 只输出路径、状态与版本，不会打印任何令牌内容，输出可以直接贴进问题反馈；`logout`
只删除本插件自己的凭证副本，不影响账号本身。

## 架构

沿用 `dsh-codebuddy-cli` 的结构：本地 loopback shim + pi-ai adapter。

```
DSH 对话窗口
   │  OpenAI /chat/completions 格式, Bearer=<本进程随机密钥>
   ▼
dsh-codearts shim  (127.0.0.1:随机端口)
   │  注入 x-auth-token: <华为云 STS security_token>
   │  + 华为云 AK/SK SDK-HMAC-SHA256 签名
   ▼
CodeArts /api/v2/chat/completions
```

shim 只监听回环地址，并校验 Host、Origin 与本进程随机密钥，其他本机进程无法冒用。

## 已知限制

- 凭证有效期约 2 小时，过期前会自动续期（刷新令牌与 DPoP 密钥绑定）；续期失败会提示重新登录。
- 上游对**每个账号**的并发会话数有硬性限制（3 个），每个会话占用约 1 分钟才释放，而且**中途
  停止生成并不减免这个占用**：即使只跑了不到一秒就停，同样会占满一个名额。这是上游行为，
  客户端无法提前释放。**在卡片上添加第二个账号即可化解** —— 插件会把请求自动轮转到还有余量
  的账号上。
- 只有一个账号时，刚停止过一次生成就立刻重新提问，仍可能要等约半分钟。插件会自动排队重试，
  不需要手动重发，但等待期间界面上不会有新内容。
- 上游的登录响应不返回用户标识（实测 `user_id` / `user_name` 都是空串），所以插件在登录完成后
  会**再问一次** `/snap-manager/v1/current/user` 拿稳定的 `user_id` 作为账号的自然键：
  同一个账号重新登录会更新原条目，不再变成新账号。这一步失败（网络/接口变动）时退回旧行为
  —— 用 DPoP 公钥当键，此时**同一账号重新登录会被当成新账号**，旧条目会因凭据失效而自行停用。
  历史遗留的重复条目可以用 `dsh-codearts identity --fix` 合并到稳定键上（先不带 `--fix` 跑一次是只读的）。
- 某个模型没出现时，用 `dsh-codearts models` 看上游到底返回了什么；上游标称的参数不一定可用：
  福利网关把 `max_tokens` 标成 393216，而聊天端点实测超过 65536 就报
  `InferHub.001001005.400`。插件按**实测上限**下发请求（免费 DeepSeek 系列 65536、
  GLM-5.2 已实测可到 131072），没实测过的模型退回 65536 保守值。
- **上下文窗口**以发现值为准，但免费档的真实窗口可能远小于标称、还会漂（issue #9）。
  遇到「超长会话必然失败」时，用 `contextWindowOverrides` 按模型纠正，例：
  `{ "deepseek-v4.1-flash-1017": 491520, "glm-5.3-flash": 774000 }`。此外，当
  `max_tokens` 已降到 8192 地板仍被判参数非法时，插件会把本次 prompt 估算记为该模型的
  上界（进程内、只收紧不放宽），下一轮直接在本地拦下并提示 `/compact` 或新建会话。
- **输出上限**也能按模型纠正（issue #15）：企业自定义模型实测可到 131072，而全局保守上限
  是 65536。用 `maxTokensOverrides` 设该模型的天花板，例：`{ "my-enterprise-model": 131072 }`
  （卡片弹层里也有「输出上限」滑块）。设过头的值由「400 → 折半重发」自动降档兜住。
- **并发**：每个账号有自己的在飞请求上限，默认 2（上游个人免费档 3 个会话、留 1 个给
  CodeArts 网页端）。企业档实测上限 5，可以把那个号调到 5 —— 卡片上每张账号卡里都有
  「并发 −/＋」，点一下立即生效、只影响该号；配置里对应 `maxConcurrentOverrides`
  （按账号覆盖）与 `maxConcurrentPerAccount`（默认值）。
- 用量账本只统计**本机经插件发出**的请求，不等于账号总额度；额度/积分以卡片上的账号余额为准，
  官方明细走卡片里的链接。账本按天保留 60 天，换机器/清 `$DSH_HOME` 即丢失。
- 文档：README 与 INSTALL 有英文版（[README.en.md](./README.en.md) / [INSTALL.en.md](./INSTALL.en.md)），
  [DEV.md](./DEV.md)（热重载开发循环）目前只有中文。

## 更新日志

各版本的改动见 [CHANGELOG.md](https://github.com/elegant01/dsh-codearts/blob/main/CHANGELOG.md)。

## 免责声明

- 本项目**仅供个人学习和研究使用**，仅驱动使用者自己的账号在本机调用，请勿用于商业用途或
  超出个人合理使用的场景。
- 使用者需遵守华为云及 CodeArts 的服务条款；因使用本项目产生的任何后果（包括但不限于账号
  被限制、服务中断），由使用者自行承担。
- 本项目作者不对任何因使用或滥用本项目产生的直接或间接损失负责。
- 本项目与华为、DeepSeek 均无关联，未获其授权或认可；文中出现的名称仅用于描述兼容关系，
  其商标权利归各自所有。

## 致谢

- [dsh-codebuddy-cli](https://github.com/fu827707013/dsh-codebuddy-cli)（MIT）— 本插件的
  DSH 插件结构、loopback shim 与 provider 注册方式均以其为参照。

## 许可证

[MIT](./LICENSE)
