# DSH CodeArts Connect

English | [中文](./README.md)

Brings Huawei Cloud CodeArts into DeepSeek Harness (DSH), so the models CodeArts offers
(GLM-5.2, Pangu, Qwen, DeepSeek, …) are usable straight from the DSH chat window.

## Features

- **Account sign-in**: click “Sign in with Huawei Cloud” once in the settings card; the
  browser finishes authorization and the credential is stored automatically — no keys to
  copy by hand.
- **AK/SK sign-in (UI input)**: enter a Huawei Cloud AK/SK (optional temporary Security
  Token and label) in the card; it is stored locally with 0600 permissions. It **coexists
  with OAuth accounts**, each with its own enable switch. Turning OAuth off lets AK/SK join
  rotation immediately; with both on, both are used. Environment variables and shell
  profiles are not read.
- **Anthropic Messages compatibility**: the internal loopback shim also serves
  `POST /anthropic/v1/messages` (streaming and non-streaming) and the pi-ai adapter defaults
  to `anthropic-messages` (config `apiProtocol` falls back to `openai-completions`).
  Thinking/tool_choice handling, vision fallback (`visionModel`) and unknown-model mapping
  (`anthropicModel`) follow the measured behaviour of `opencode-codearts`.
- **SM4-GCM transport encryption (optional, off by default)**: a switch on the card’s
  Display tab covers both the OpenAI and Anthropic protocols. When enabled, chat requests
  first negotiate a P-256 session key (`/api/v1/security/key-exchange`), then encrypt the
  request body and decrypt the response stream with SM4-GCM. Negotiation or encryption
  failures fall back to signed plaintext, so the feature is purely additive.
- **Aligned with opencode-codearts v1.3.5 / CLI 26.12.8.5**: the risk-control headers now
  use the CLI 26.12.8.5 version; upstream `ModelArts.81101/81114` model rate limits are
  normalized to a retryable 429 `codearts_upstream_rate_limit` with `Retry-After`; raw
  model metadata such as `model_mode` is preserved; `glm-5.4` is added to the parameter
  table and display-name mapping.
- **Automatic renewal**: the credential is renewed before it expires. If renewal fails the
  card tells you to sign in again instead of silently using a dead credential.
- **Multiple accounts with rotation**: store more than one account (sign in again from the
  card). When one account has no free session slot, the request moves to the next account
  instead of waiting — this is the actual fix for “I stopped a generation and the next
  question takes half a minute”.
- **Optional models**: choose which models appear in the picker (config `enabledModels`).
  Unchecking one only stops recommending it; sessions already using it keep working. An
  empty selection means “offer everything”.
- **Model discovery**: the plugin fetches the account’s real model list on startup and
  hourly (built-in, limited-time benefit and agent-center sources merged) and falls back to
  the built-in seed list when that fails.
- **Local usage**: the card and `dsh-codearts usage` show today’s and lifetime request and
  token counts (per model, per account), plus each account’s **session-slot occupancy** —
  which is exactly why a turn had to wait. CodeArts exposes no quota API, so these are the
  requests this machine sent through the plugin; the card links to the official usage page.
- **Usage trends**: two charts on top of the Usage tab — a bar per day for the last seven
  days showing the **cache-hit rate** (three colour bands; a dip means the system-prompt
  prefix changed or the context grew), plus today’s token volume bucketed by hour. Hourly
  buckets start with this version and are not backfilled; hosts that do not return the two
  series simply skip the charts.
- **Image input**: models with vision support accept pasted or dropped images in a chat.
- **Sidebar icon**: optional. Tick it on the card’s Display tab and a CodeArts icon joins
  the DSH icon column, opening the full-page version of the settings card in the middle
  column (config `showSidebarPanel`; off by default, since that column is shared by the
  whole host).
- **Fallback path**: when no OAuth account exists, the card’s AK/SK form (saved locally)
  serves as the fallback sign-in method.
- **CLI**: `status` / `models` / `usage` / `identity` / `doctor` / `logout` for checking
  sign-in state, discovering models and reading usage without a GUI.

## Measured model parameters (from the reference project)

Aligned with `opencode-codearts v1.3.5` (updated 2026-12-27; baseline measurements 2026-12-13; catalogue `context` / `output` are product values, not upstream hard limits).

ModelScope cards verified against the actual `/v1/model/builtin` `model_id`:

| Request id | ModelScope card | Real input limit | Output | Note |
| --- | --- | ---: | ---: | --- |
| `GLM-5.2` | [ZhipuAI/GLM-5.2](https://modelscope.cn/models/ZhipuAI/GLM-5.2) | 307,200 | 131,072* | upstream id `glm-5.2` |
| `openpangu-2.1-pro` | no public card | 512,000 | 70,000 measured | catalogue 65,535 is proxy-side |
| `glm-5.3` | [ZhipuAI/GLM-5.3](https://modelscope.cn/models/ZhipuAI/GLM-5.3) | 1,044,480 | 131,072* | |
| `glm-5.4` | [ZhipuAI/GLM-5.4](https://modelscope.cn/models/ZhipuAI/GLM-5.4) | 1,048,576 (catalogue) | 65,536 | new model (`model_mode: ultimate`, image input) |
| `glm-5.3-flash` | [ZhipuAI/GLM-5.3-Flash](https://modelscope.cn/models/ZhipuAI/GLM-5.3-Flash) | ~1,048,576 | 131,072* | image input |
| `glm-5.2-sft-harmony` | no public card | 196,608 | 131,072* | upstream id `glm-5.2-harmony` |
| `deepseek-v4.1-flash-1017` | [deepseek-ai/DeepSeek-V4.1-Flash-1017](https://modelscope.cn/models/deepseek-ai/DeepSeek-V4.1-Flash-1017) | 1,048,576 | 131,072* | image input |
| `kimi-k3` | [moonshotai/Kimi-K3](https://modelscope.cn/models/moonshotai/Kimi-K3) | 1,048,576 | 131,072* | image input |
| `kimi-k3.1-pro` | [moonshotai/Kimi-K3.1-Pro](https://modelscope.cn/models/moonshotai/Kimi-K3.1-Pro) | 1,048,576 | 131,072* | image input |
| `speed` | no standalone card | 1,048,576 | 131,072* | measured routing to `deepseek-v4.1-flash-1017` |

\* The upstream accepts `max_tokens=131072`; this plugin still caps to the catalogue output limit (65,536 / 65,535) to avoid `InferHub.001001005.400`.

## Install

See [INSTALL.en.md](./INSTALL.en.md) for the full walkthrough. In short: put
`package.json` + `lib/` + `cordis.patch.yml` into
`profiles/<profile>/node_modules/dsh-codearts/` and register the package in the profile’s
`package.json`, `node_modules/.package-map.json` and `node_modules/.modules.yaml`.

```sh
# build from this repository
pnpm install && pnpm run build
node scripts/deploy.mjs [profileDir]     # defaults to <home>/.dsh/profiles/desktop
```

Debugging does not require restarting DSH every time: see [DEV.md](./DEV.md) (Chinese) —
host-side changes hot-reload through `dsh-hmr`, and the client card is swapped into the
browser by `dsh-client-hmr`.

## Usage

1. Open DSH settings → CodeArts card → “Sign in with Huawei Cloud”; where OAuth is not
   available, expand “Use AK/SK sign-in (saved locally)” and enter an AK/SK.
2. The browser opens the authorization page → sign in → it redirects back to a local
   callback and the credential is stored. AK/SK is written to the same 0600 credential
   document (`.codearts-accounts.json`); the UI only ever shows a masked AK.
3. Start a new conversation, pick the `codearts` provider, then pick a model (the default
   wire protocol is `anthropic-messages`; set `apiProtocol` to `openai-completions` to fall
   back).

## CLI

```sh
dsh plugin --profile <profile> exec dsh-codearts login             # OAuth sign-in from the CLI (prints the URL)
dsh plugin --profile <profile> exec dsh-codearts status [--json]   # sign-in state + seed model list
dsh plugin --profile <profile> exec dsh-codearts models [--json]   # discover the account's real models
dsh plugin --profile <profile> exec dsh-codearts usage [--json]    # local usage ledger (not account quota)
dsh plugin --profile <profile> exec dsh-codearts identity [--fix]  # stable account ids; merge duplicates
dsh plugin --profile <profile> exec dsh-codearts doctor            # secret-free diagnostics
dsh plugin --profile <profile> exec dsh-codearts logout            # drop the credential this plugin stored
```

`models` is the first thing to run when a model is missing from the picker: it prints what
the upstream actually returns (built-in / limited-time benefit / agent-center, merged)
rather than the hand-maintained seed list.

`usage` reads the plugin’s own ledger (`$DSH_HOME/.codearts-usage.json`, kept per day for
60 days) — **not an account balance**: CodeArts has no quota API. Official detail lives at
`codearts.huaweicloud.com/portal/settings/personal-usage`, which the card also links to.

`identity` prints the stable upstream `user_id` for each stored account (the same id twice
means a duplicate entry); `--fix` merges those onto the stable key and backfills
`user_name` / `domain_id`.

`doctor` prints only paths, booleans and versions — never token material — so its output is
safe to paste into a bug report. `logout` removes only this plugin’s own copy of the
credential; nothing outside the plugin is touched.

## Architecture

The structure follows `dsh-codebuddy-cli`: a local loopback shim plus a pi-ai adapter.

```
DSH chat window
   │  OpenAI /chat/completions, Bearer=<per-process random secret>
   ▼
dsh-codearts shim  (127.0.0.1:random port)
   │  injects x-auth-token: <Huawei Cloud STS security_token>
   │  + Huawei Cloud AK/SK SDK-HMAC-SHA256 signature
   ▼
CodeArts /api/v2/chat/completions
```

The shim binds loopback only and validates Host, Origin and the per-process secret, so
other local processes cannot impersonate it.

## Known limitations

- Credentials last about 2 hours and are renewed before expiry (the refresh token is bound
  to the DPoP key). When renewal fails, the card asks you to sign in again.
- The upstream caps concurrent sessions **per account** at 3, and a session is only
  released after about a minute — **stopping a generation does not give the slot back**:
  even a run that lasted under a second occupies one for the full minute. That is upstream
  behaviour and the client cannot release it early. **Adding a second account in the card
  works around it**, because requests rotate to an account with room.
- With a single account, asking again right after stopping a generation may still take
  about half a minute. The plugin queues and retries automatically; the UI simply shows
  nothing new while it waits.
- The login response carries no user identity (measured: `user_id` / `user_name` are empty
  strings), so after signing in the plugin asks
  `/snap-manager/v1/current/user` for the stable `user_id` and keys accounts on that: a
  re-login of the same account updates the existing entry instead of creating a new one.
  When that probe fails (network, API change) the old behaviour returns — accounts keyed by
  their DPoP public key, where a re-login looks like a new account and the old entry goes
  stale on its own. Legacy duplicates can be merged with `dsh-codearts identity --fix`
  (running it without `--fix` is read-only).
- Advertised parameters are not always usable: the benefit gateway advertises `max_tokens`
  393216, while the chat endpoint rejects anything above 65536 with
  `InferHub.001001005.400`. Requests are clamped to the **measured** ceiling per model
  (65536 for the free DeepSeek family, 131072 for GLM-5.2, which was measured); models
  without a measurement fall back to the conservative 65536.
- **Context window** starts from the discovered value, but the free tier’s real window can be
  far smaller than advertised and it drifts (issue #9). When long sessions always fail, correct
  it per model with `contextWindowOverrides`, e.g.
  `{ "deepseek-v4.1-flash-1017": 491520, "glm-5.3-flash": 774000 }`. Separately, when
  `max_tokens` is already at the 8192 floor and upstream still rejects the request, the plugin
  records this request’s prompt estimate as that model’s upper bound (in-process, tighten-only),
  so the next round is blocked locally with a `/compact` or new-session hint.
- **Output limit** is overridable per model too (issue #15): enterprise custom models were
  measured at 131072, while the conservative global cap is 65536. Set that model’s ceiling with
  `maxTokensOverrides`, e.g. `{ "my-enterprise-model": 131072 }` (the card popover has an
  “Output limit” slider as well). Values that are too high self-heal via the 400 → halve retry.
- **Concurrency**: each account has its own in-flight cap, default 2 (the free tier allows
  3 sessions, leaving one for the CodeArts web console). Enterprise plans were measured at 5 —
  raise just that account with the −/＋ stepper inside its card; changes apply immediately and
  only affect that account. Config keys: `maxConcurrentOverrides` (per account) and
  `maxConcurrentPerAccount` (the default).
- The usage ledger counts only requests **this machine sent through the plugin**, so its
  numbers are not an account total; the card links to the official page. The ledger keeps
  60 days and is lost when you move machines or clear `$DSH_HOME`.
- Docs: README and INSTALL have English versions; [DEV.md](./DEV.md) (hot-reload dev loop)
  is Chinese-only for now.

## Changelog

See [CHANGELOG.md](https://github.com/elegant01/dsh-codearts/blob/main/CHANGELOG.md) for the changes in each release.

## Disclaimer

- This project is **for personal study and research only**. It drives the user’s own
  account from the user’s own machine; do not use it commercially or beyond reasonable
  personal use.
- Users must comply with the Huawei Cloud and CodeArts terms of service. Any consequence of
  using this project (including but not limited to account restrictions or service
  interruption) is the user’s own responsibility.
- The author is not liable for any direct or indirect loss caused by using or misusing this
  project.
- This project is not affiliated with, authorized by, or endorsed by Huawei or DeepSeek.
  Product names appear only to describe compatibility, and their trademarks belong to their
  respective owners.

## Acknowledgements

- [dsh-codebuddy-cli](https://github.com/fu827707013/dsh-codebuddy-cli) (MIT) — this
  plugin’s DSH plugin structure, loopback shim and provider registration follow it.

## License

[MIT](./LICENSE)
