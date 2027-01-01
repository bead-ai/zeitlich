# Changelog

All notable changes to this project will be documented in this file.

## [0.3.1](https://github.com/bead-ai/zeitlich/compare/v0.3.0...v0.3.1) (2027-01-01)


### Bug Fixes

* replace ts-results with our own Ok and Err ([#158](https://github.com/bead-ai/zeitlich/issues/158)) ([35475ed](https://github.com/bead-ai/zeitlich/commit/35475ed789728270c5955c0e8baa883734cbcb83))

## [0.3.0](https://github.com/bead-ai/zeitlich/compare/v0.2.56...v0.3.0) (2026-12-31)


### ⚠ BREAKING CHANGES

* the minimum Node.js version is now 22.
* several APIs change shape, without deprecated aliases. To upgrade from 0.2:
    - **In-flight workflows** started on 0.2 do not replay on 0.3. Let them finish on the old worker, or use [Worker Versioning](https://docs.temporal.io/worker-versioning). Stored threads stay readable.
    - **Requirements:** Node.js 22 or later and `@temporalio/*` 1.18 or later. `zod`, `@opentelemetry/api`, `@temporalio/activity`, `@temporalio/client` and `@temporalio/workflow-streams` are required peers. The Anthropic adapter also needs `@anthropic-ai/bedrock-sdk` and `@anthropic-ai/vertex-sdk`.
    - **Search attribute:** register `agentStatus` once per namespace, or the server rejects workflows made with `defineWorkflow` and `defineSubagentWorkflow`: `temporal operator search-attribute create --name agentStatus --type Keyword`.
    - **Subagents:** each one is a tool under its own name. The single `Subagent` tool, `createSubagentTool` and `SubagentContinuationCaps` are gone, so update prompts and hooks that name them. The subagent hook `onPostExecution` is now `onPostExecutionSuccess`.
    - **Tool hooks:** `onPostToolUse` runs for failed calls too and carries an `outcome`. Use `onPostToolUseSuccess` to get the `result`.
    - **System prompt:** pass `systemPrompt` to `createSession`, not in the state manager's `initialState`.
    - **Token usage:** read `stateManager.getTotalUsage()` or the session result's `usage`. The flat counters on the agent state (`totalInputTokens` and the rest) are gone.
    - **Virtual filesystem:** `virtualFsOps` is now `virtualFs.ops`. `withVirtualFs(client, resolver, handler)` is now `bindVirtualFs(client, resolver).wrap(handler)`. Use `stateManager.getFileTree()` instead of `fileTree` in the state, and `inlineContent` on an entry instead of `inlineFiles`. `TreeMutation`, `applyVirtualTreeMutations` and `getMutations()` are gone: wrapped handlers report `fileWrites`, and `refreshFileTree` on a tool or subagent covers other changes.
    - **Anthropic adapter:** `createAnthropicAdapter` holds the thread only. Create the invoker with `createAnthropicModelInvoker({ redis, client, provider, model })`. `provider` defaults to `bedrock`, so pass `anthropic` for Anthropic's own API.
    - **Google GenAI adapter:** names are spelled `GoogleGenAi`, not `GoogleGenAI`, for example `createGoogleGenAiAdapter`.
    - **Threads:** `onForkPrepareThread` and `onForkTransform` run in the adapter's `forkThread` operation, not in a thread manager's `fork()`. `getThreadMessageDedupKey` replaces `getThreadDedupKey`.
    - **Errors:** expected failures such as `SandboxNotFoundError` are tagged values, not `Error` subclasses. Replace `instanceof` with `decodeFailure(error)` from `zeitlich/errors` and read the tag, for example `sandbox.not_found`. Your own providers throw them with `toApplicationFailure(...)`.

### Features

* `zeitlich/testing`, a test harness on a real Temporal test server ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))
* action log, live stream, run timelines and maps, and the sidecar analyser ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))
* adapters for OpenAI, Kernel browsers and remote MCP servers ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))
* add conversations, background agents, run inspection and new adapters ([#147](https://github.com/bead-ai/zeitlich/issues/147)) ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))
* background subagents and tools ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))
* Claude through Bedrock and Vertex in the Anthropic adapter ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))
* conversations, mid-run messages and stopping a session ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))
* require Node.js 22 and typecheck with TypeScript 7 ([#149](https://github.com/bead-ai/zeitlich/issues/149)) ([ab84d74](https://github.com/bead-ai/zeitlich/commit/ab84d74bda3ef9859275c49a46dfde25d7a8eef1))
* run inspection, also as MCP tools ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))
* structured final output, file change notices, memory and prompt blocks ([05ce639](https://github.com/bead-ai/zeitlich/commit/05ce639a25a5b1bbe39c04149df4958a81e453a3))


### Code Refactoring

* **tool-router:** simplify BrowserContext and update handler type ([6fa1263](https://github.com/bead-ai/zeitlich/commit/6fa12638e948e617d618b45156506d7ab89908fa))

## [0.2.56](https://github.com/bead-ai/zeitlich/compare/v0.2.55...v0.2.56) (2026-06-30)


### Miscellaneous Chores

* release 0.2.56 ([aabcc76](https://github.com/bead-ai/zeitlich/commit/aabcc769865e22ec084552343de575e7567af952))

## [0.2.55](https://github.com/bead-ai/zeitlich/compare/v0.2.54...v0.2.55) (2026-06-26)


### Features

* **session:** enhance thread state management with adapter ID ([46fe4ac](https://github.com/bead-ai/zeitlich/commit/46fe4ac0873b218dec57cb446840dc04258e4fdf))


### Bug Fixes

* share missing types ([e2172a9](https://github.com/bead-ai/zeitlich/commit/e2172a97d4a614f8f3c70eb019237d5d741c6245))


### Miscellaneous Chores

* release 0.2.55 ([8624999](https://github.com/bead-ai/zeitlich/commit/862499963f8ea54204bd8725b51e3e8ab0ccd4e0))

## [0.2.54](https://github.com/bead-ai/zeitlich/compare/v0.2.53...v0.2.54) (2026-06-23)


### Features

* **subagent:** add support for search attributes in child workflows ([d76d979](https://github.com/bead-ai/zeitlich/commit/d76d9792f95a6e366f80e4550e99334652669d68))


### Miscellaneous Chores

* release 0.2.54 ([de71966](https://github.com/bead-ai/zeitlich/commit/de7196675067cc6355103c3815662b5905dc5bf8))

## [0.2.53](https://github.com/bead-ai/zeitlich/compare/v0.2.51...v0.2.53) (2026-06-09)


### Features

* **hooks:** add TurnComplete hook for tracking agent turn completions ([b81c610](https://github.com/bead-ai/zeitlich/commit/b81c6109a66ee291e174103b261c8a1ca224f9ec))
* **session:** enhance session end hook to include token usage metrics ([9c8052d](https://github.com/bead-ai/zeitlich/commit/9c8052d1b740ddf4c8f35a743bc2aa22c8cfc792))


### Bug Fixes

* JsonSerializable value type supporting null ([71c485b](https://github.com/bead-ai/zeitlich/commit/71c485bfd28f01e091b614771c498120882fc617))


### Miscellaneous Chores

* release 0.2.52 ([6299aab](https://github.com/bead-ai/zeitlich/commit/6299aab77c0e266ba5c48855fe8414019cc53cb2))
* release 0.2.53 ([b1b612e](https://github.com/bead-ai/zeitlich/commit/b1b612e38369aa1ab0eddeb7d72969db9eeb9fae))

## [0.2.51](https://github.com/bead-ai/zeitlich/compare/v0.2.50...v0.2.51) (2026-06-07)


### Features

* **thread:** add ttlSeconds override to model invokers and adapters ([#135](https://github.com/bead-ai/zeitlich/issues/135)) ([f70e2ea](https://github.com/bead-ai/zeitlich/commit/f70e2eac8250ab854d5b7a3262ce919c9199b1c1))


### Miscellaneous Chores

* release 0.2.51 ([aeb4275](https://github.com/bead-ai/zeitlich/commit/aeb42750883fab0e8e5d9f0770ff29bb3ef81331))

## [0.2.50](https://github.com/bead-ai/zeitlich/compare/v0.2.49...v0.2.50) (2026-06-05)


### ⚠ BREAKING CHANGES

* consumers must pass a node-redis (`redis`) client instead of an ioredis instance; the `ioredis` peer dependency is replaced by `redis`.
* the zeitlich/adapters/sandbox/inmemory and zeitlich/adapters/sandbox/inmemory/workflow entrypoints are removed.

### Features

* add onSessionExit callback to WorkflowSessionInput and WorkflowConfig ([#132](https://github.com/bead-ai/zeitlich/issues/132)) ([d5828dc](https://github.com/bead-ai/zeitlich/commit/d5828dcb284632cdc23c4597479a4219fe6f32dc))
* enhance persistThreadState functionality for improved state management ([7913096](https://github.com/bead-ai/zeitlich/commit/7913096b2abea734231200d28377a5fbcc1d0a9f))
* Gemini parallel tool fixes, generation config passthrough, and Redis-backed context caching ([#129](https://github.com/bead-ai/zeitlich/issues/129)) ([1866947](https://github.com/bead-ai/zeitlich/commit/1866947ba4a93721106c202d5186940d48d9768c))
* migrate from ioredis to node-redis ([#131](https://github.com/bead-ai/zeitlich/issues/131)) ([838ba23](https://github.com/bead-ai/zeitlich/commit/838ba23c0b9e1335c6f594b5fb7a61d0ffeda121))


### Bug Fixes

* redis EX ([c393cf7](https://github.com/bead-ai/zeitlich/commit/c393cf7e394ad9720f141c01a0e5a88d318b80d1))


### Code Refactoring

* remove shipped in-memory sandbox adapter ([#133](https://github.com/bead-ai/zeitlich/issues/133)) ([b83192b](https://github.com/bead-ai/zeitlich/commit/b83192bb06d5fb5df957779715c96573a9e2a52f))


### Miscellaneous Chores

* release 0.2.50 ([4e78048](https://github.com/bead-ai/zeitlich/commit/4e780481242a99a316b09e803e01b60891930017))

## [0.2.49](https://github.com/bead-ai/zeitlich/compare/v0.2.48...v0.2.49) (2026-05-25)


### Features

* add persistThreadState callback to RouterContext and ProcessToolCallsContext ([3aa40f3](https://github.com/bead-ai/zeitlich/commit/3aa40f3743878b0da146ff1c57dc191cd83d04c6))
* add persistThreadState callback to RouterContext and ProcessToolCallsContext ([ba5962e](https://github.com/bead-ai/zeitlich/commit/ba5962e6f757e8921129e80a910b5c09ff428877))


### Miscellaneous Chores

* release 0.2.49 ([47ad2f6](https://github.com/bead-ai/zeitlich/commit/47ad2f6da81339a50e5dbe85094f98853a811b86))

## [0.2.48](https://github.com/bead-ai/zeitlich/compare/v0.2.47...v0.2.48) (2026-05-25)


### Features

* add assistantMessageId to RouterContext and ProcessToolCallsContext ([135737d](https://github.com/bead-ai/zeitlich/commit/135737dd18688ee7d102fe249322ae68512be3f4))
* add assistantMessageId to RouterContext and ProcessToolCallsContext ([81f602c](https://github.com/bead-ai/zeitlich/commit/81f602c20f2ba406b87f71ca394438ab140feea5))


### Miscellaneous Chores

* release 0.2.48 ([7371a00](https://github.com/bead-ai/zeitlich/commit/7371a00ac9de9eccaee58ee76c3e6294a8e5d7f2))

## [0.2.47](https://github.com/bead-ai/zeitlich/compare/v0.2.46...v0.2.47) (2026-05-24)


### Features

* add atomic multi edit tool and evals ([#121](https://github.com/bead-ai/zeitlich/issues/121)) ([d48b078](https://github.com/bead-ai/zeitlich/commit/d48b0789dd42e1cb96d451cd2b1628f7cf0b56be))
* **anthropic:** add Bedrock-compatible prompt caching ([#122](https://github.com/bead-ai/zeitlich/issues/122)) ([ff2d031](https://github.com/bead-ai/zeitlich/commit/ff2d0313b470bf66120207f72d765f2c3b489c1c))
* cold-tier thread heartbeats + per-op activity timeouts ([#124](https://github.com/bead-ai/zeitlich/issues/124)) ([ea7f5ff](https://github.com/bead-ai/zeitlich/commit/ea7f5ff681e717fcd211a85c78638491ec43a9ce))
* **subagent:** add newThreadSource field to control thread behavior ([9b92902](https://github.com/bead-ai/zeitlich/commit/9b929021c7f2d693645dfdcdb4ddd6c829d6b6b2))
* **subagent:** enhance thread handling with newThreadSource logic ([4c644f2](https://github.com/bead-ai/zeitlich/commit/4c644f2d1107abc15898e9af0e5c8a47c2e40abf))


### Bug Fixes

* stop returning tool input from tasks tool handlers ([0afbb2d](https://github.com/bead-ai/zeitlich/commit/0afbb2d3ccb373a386048f1c951a57968d8ad4d8))


### Miscellaneous Chores

* release 0.2.47 ([a339e1d](https://github.com/bead-ai/zeitlich/commit/a339e1d532f763f50a77d1ce00cd61b1b97d6b5e))

## [0.2.46](https://github.com/bead-ai/zeitlich/compare/v0.2.45...v0.2.46) (2026-05-22)


### Features

* **thread:** tiered Redis + cold thread storage ([#118](https://github.com/bead-ai/zeitlich/issues/118)) ([6c8c88d](https://github.com/bead-ai/zeitlich/commit/6c8c88d6cb2cad4697b570203a6483ccfc75ff2a))


### Miscellaneous Chores

* release 0.2.46 ([ca5c847](https://github.com/bead-ai/zeitlich/commit/ca5c847f90eb261119e47e06f6796bb2f868cd13))

## [0.2.45](https://github.com/bead-ai/zeitlich/compare/v0.2.44...v0.2.45) (2026-05-20)


### Bug Fixes

* onSessionStart after hydration ([2a15f62](https://github.com/bead-ai/zeitlich/commit/2a15f6275a91ccdf92df161af1ac72f72604d5b9))


### Miscellaneous Chores

* release 0.2.45 ([9658918](https://github.com/bead-ai/zeitlich/commit/96589182b888a80290fdf6566026a749b46a7fb6))

## [0.2.44](https://github.com/bead-ai/zeitlich/compare/v0.2.43...v0.2.44) (2026-05-20)


### ⚠ BREAKING CHANGES

* **session:** rehydrate no longer clobbers freshly resolved fileTree ([#114](https://github.com/bead-ai/zeitlich/issues/114))

### Bug Fixes

* **session:** rehydrate no longer clobbers freshly resolved fileTree ([#114](https://github.com/bead-ai/zeitlich/issues/114)) ([9af7294](https://github.com/bead-ai/zeitlich/commit/9af72943a72302462346cd32e48df4c5d5d76687))


### Miscellaneous Chores

* release 0.2.44 ([ee0258d](https://github.com/bead-ai/zeitlich/commit/ee0258de6bcb0cd30223db724f0162058fbc42ee))

## [0.2.43](https://github.com/bead-ai/zeitlich/compare/v0.2.42...v0.2.43) (2026-05-19)


### Features

* **state:** add functionality to strip runtime fields from persisted slice ([015ac91](https://github.com/bead-ai/zeitlich/commit/015ac91f22aee9728d709184831ef055fe76bf8c))


### Bug Fixes

* **session:** update session exit reason for WAITING_FOR_INPUT state ([521c770](https://github.com/bead-ai/zeitlich/commit/521c770ec092167fac1c75f6c469583661702b1a))


### Miscellaneous Chores

* release 0.2.43 ([10588b3](https://github.com/bead-ai/zeitlich/commit/10588b3a9a9f45dbd5bf7abcd0067f240f9a5c2f))

## [0.2.42](https://github.com/bead-ai/zeitlich/compare/v0.2.41...v0.2.42) (2026-05-05)


### ⚠ BREAKING CHANGES

* **sandbox:** `SandboxProvider` / `SandboxOps` are now generic over a `TCaps` capability set. Cells that can't execute at runtime (e.g. `daytona` paired with a `fork` continuation) now fail to typecheck at the `defineSubagent` / `createSession` site instead of throwing at runtime. Adapters and proxy factories are typed accordingly; see [#109](https://github.com/bead-ai/zeitlich/pull/109).
* **sandbox:** drop the bedrock (Code Interpreter) adapter. Removes the `./adapters/sandbox/bedrock` and `./adapters/sandbox/bedrock/workflow` subpath exports and the `@aws-sdk/client-bedrock-agentcore` peer dependency; see [#108](https://github.com/bead-ai/zeitlich/pull/108).


### Features

* **sandbox:** capability-generic `SandboxProvider` / `SandboxOps` contracts ([#109](https://github.com/bead-ai/zeitlich/pull/109))


### Bug Fixes

* **subagent:** type DEFAULT_SUBAGENT_WORKFLOW_RUN_TIMEOUT as Duration ([3b78feb](https://github.com/bead-ai/zeitlich/commit/3b78feb2faa0a9646d41ef420417192ea2123914))


### Miscellaneous Chores

* **sandbox:** remove bedrock adapter + restore main typecheck ([#108](https://github.com/bead-ai/zeitlich/pull/108))

## [0.2.41](https://github.com/bead-ai/zeitlich/compare/v0.2.40...v0.2.41) (2026-05-04)


### ⚠ BREAKING CHANGES

* **deps:** Consumers must now explicitly install @temporalio/workflow, @temporalio/common, and @temporalio/plugin in their own package.json. Most already do (they're Temporal apps), but this is technically a breaking change to zeitlich's install surface.

### Features

* **deps:** move @temporalio/* from regular deps to peer deps ([e565921](https://github.com/bead-ai/zeitlich/commit/e565921583d6bd3f6e64f7b0915c6d324fd332a3))
* **sandbox/e2b:** add keepAliveMs to refresh sandbox lifetime on get() ([95ae072](https://github.com/bead-ai/zeitlich/commit/95ae07224609d80ee00c0e091d771e3cb81739b7))
* **sandbox/e2b:** refresh sandbox lifetime on every provider.get() ([cda30f3](https://github.com/bead-ai/zeitlich/commit/cda30f31f209003366ebad035712064268631c01))
* **session:** add usage tracking to session and subagent workflow ([856cfa7](https://github.com/bead-ai/zeitlich/commit/856cfa78eaffc85b140bbf71893b8e1498d129a0))
* **tool-router:** allow custom sandboxNotFoundToolResponse ([72eefd7](https://github.com/bead-ai/zeitlich/commit/72eefd7a45c3c24305e08398995abffaa126b51f))
* **tool-router:** opt-in translation of SandboxNotFoundError in withSandbox ([6c3c242](https://github.com/bead-ai/zeitlich/commit/6c3c2428c993fcf9349389d4d492b66290bd060c))


### Bug Fixes

* **deps:** drop unused @temporalio/plugin peer dep ([51c82af](https://github.com/bead-ai/zeitlich/commit/51c82afc2a84ddfbe41fc534ca0c3e696f3e567c))
* **sandbox/e2b:** honour per-call keepAliveMs in restore() and fork() ([d995bde](https://github.com/bead-ai/zeitlich/commit/d995bdeae75fcf58733a1bd6dc6985aa6d76e073))
* **sandbox/e2b:** narrow connect() catch to genuine not-found errors ([81b9023](https://github.com/bead-ai/zeitlich/commit/81b9023710da31e238a4ff72c4ff4b85d92b35a1))
* **skills:** embed skill resourceContents on file tree entries ([34e14f8](https://github.com/bead-ai/zeitlich/commit/34e14f8af9f6e42485c671da3f7a5373a042cd1e))
* **skills:** embed skill resourceContents on file tree entries ([8755d27](https://github.com/bead-ai/zeitlich/commit/8755d27f13d8b374cb02c97b315c823305ed9eb6))
* stop halting workflow when waiting ([7ab652b](https://github.com/bead-ai/zeitlich/commit/7ab652b128db2646c030d1b3736a37b760e3c5f0))
* **tool-router:** rewrite SandboxNotFound tool response message ([41fab85](https://github.com/bead-ai/zeitlich/commit/41fab85c3e3c6268c4018429d74eded898742c69))


### Code Refactoring

* **sandbox/e2b:** drop per-create keepAliveMs override ([86d3776](https://github.com/bead-ai/zeitlich/commit/86d3776859ca936e40c0b2c83398ae13a01c1aa7))


### Documentation

* **sandbox/e2b:** clarify connect() timeoutMs is monotonic-extend ([305613d](https://github.com/bead-ai/zeitlich/commit/305613dc1fa82a0f94ae7d055e965493a0b11da5))
* **sandbox/e2b:** clarify timeoutMs is a lifetime, not an idle timeout ([57baa16](https://github.com/bead-ai/zeitlich/commit/57baa16403eccf49266fb2ebc55f26c9d77197fe))


### Miscellaneous Chores

* release 0.2.41 ([9046444](https://github.com/bead-ai/zeitlich/commit/90464448801828cab4af842439a51367ca605b25))

## [0.2.40](https://github.com/bead-ai/zeitlich/compare/v0.2.39...v0.2.40) (2026-04-23)


### Bug Fixes

* missing onSessionExit input ([064bfbf](https://github.com/bead-ai/zeitlich/commit/064bfbf501ea00d3fd361f6d736bafbd828a415f))


### Miscellaneous Chores

* release 0.2.40 ([917e5bb](https://github.com/bead-ai/zeitlich/commit/917e5bb5a5e5d5bb259f15c00438fbef1da59c0e))

## [0.2.39](https://github.com/bead-ai/zeitlich/compare/v0.2.38...v0.2.39) (2026-04-23)


### ⚠ BREAKING CHANGES

* persist tasks + custom state slice alongside thread ([#103](https://github.com/bead-ai/zeitlich/issues/103))
* RunAgentConfig now requires `assistantMessageId`. The session pre-generates the id the upcoming assistant message will be stored under and threads it through the runAgent activity so the activity itself can truncate the thread from that id on entry — giving deterministic rewinds (reuse the same id) and free time-travel via Temporal workflow reset.

### Features

* id-based thread rewinds via pre-assigned assistantMessageId ([#98](https://github.com/bead-ai/zeitlich/issues/98)) ([9ab46a2](https://github.com/bead-ai/zeitlich/commit/9ab46a2604576546793c393ecbc08fa2a4784db3))
* persist tasks + custom state slice alongside thread ([#103](https://github.com/bead-ai/zeitlich/issues/103)) ([79eaca2](https://github.com/bead-ai/zeitlich/commit/79eaca29734145e5b6fae763839791cfd9a45ca0))
* **thread:** add fork-time transform hooks ([#100](https://github.com/bead-ai/zeitlich/issues/100)) ([0c98a39](https://github.com/bead-ai/zeitlich/commit/0c98a39d3068ad6c93e5055ab5123e4742f7534a))
* **thread:** expose adapter identity, key-layout helpers, and thread TTL ([bdfdc7b](https://github.com/bead-ai/zeitlich/commit/bdfdc7b021b6c6da788df39277649770c86a135b))
* **thread:** expose adapter identity, key-layout helpers, and thread TTL ([527955c](https://github.com/bead-ai/zeitlich/commit/527955cf93fd57579e4e33197218e175f5a8a0bf))


### Bug Fixes

* linting ([362ef6e](https://github.com/bead-ai/zeitlich/commit/362ef6e350c84609e26192e8de709ce4f8af22a0))
* **subagent:** propagate child workflow failures instead of hanging ([#99](https://github.com/bead-ai/zeitlich/issues/99)) ([901d2e6](https://github.com/bead-ai/zeitlich/commit/901d2e6bab68e631a8bb5d2fbef1853bc03fc64e))


### Documentation

* expand RELEASING.md with troubleshooting and release-as guidance ([#97](https://github.com/bead-ai/zeitlich/issues/97)) ([011dfd2](https://github.com/bead-ai/zeitlich/commit/011dfd26e77945cca5a656f09dcbc30ce88b3b66))


### Miscellaneous Chores

* release 0.2.39 ([f2f9784](https://github.com/bead-ai/zeitlich/commit/f2f9784bc17a3df91f75e52faa9a33a5feb92a22))

## [0.2.38](https://github.com/bead-ai/zeitlich/compare/v0.2.37...v0.2.38) (2026-04-21)


### Features

* **sandbox:** provider defaults and per-call options on snapshot/restore/fork ([#94](https://github.com/bead-ai/zeitlich/issues/94)) ([ff69033](https://github.com/bead-ai/zeitlich/commit/ff690332b85afc2694067eb24f267aa7af3c4910))
* **thread:** allow tool handlers to request a rewind ([#92](https://github.com/bead-ai/zeitlich/issues/92)) ([e140187](https://github.com/bead-ai/zeitlich/commit/e140187fc4bc5b3a26aeb9f0255865360c68e8e8))


### Code Refactoring

* **subagent:** rename startChild to executeChild in integration tests ([c6baecd](https://github.com/bead-ai/zeitlich/commit/c6baecde8d8d1800f7cad4129dc403a09fc8f397))


### Miscellaneous Chores

* release 0.2.38 ([f677e3f](https://github.com/bead-ai/zeitlich/commit/f677e3feb681cc44a813e445563650cdc5eb9ded))

## [0.2.37](https://github.com/bead-ai/zeitlich/compare/v0.2.36...v0.2.37) (2026-04-20)


### Features

* add ctx to onPostCreat hook ([f5f876a](https://github.com/bead-ai/zeitlich/commit/f5f876a4aef3e1d8eb1edd2a7a4157838c24514c))
* **sandbox:** add snapshot-driven continuation for subagents ([#90](https://github.com/bead-ai/zeitlich/issues/90)) ([fb3e770](https://github.com/bead-ai/zeitlich/commit/fb3e770a98ea254e9b991ca0e0babdd3ed3dedf7))


### Bug Fixes

* add missing e2b options ([93652ee](https://github.com/bead-ai/zeitlich/commit/93652ee98b33792d0cb89360213f8ac02731ff74))
* update sandbox readiness handling in session and workflow ([7c5bb29](https://github.com/bead-ai/zeitlich/commit/7c5bb29c7feab58ec07490d3516b889049b5cc14))


### Code Refactoring

* **sandbox:** update onPostCreate hook to receive live sandbox instance ([b935c0f](https://github.com/bead-ai/zeitlich/commit/b935c0fb420cc142ebf41c6ebed021c8f8a504fb))
* **subagent:** delegate snapshot cleanup to owning child workflows ([#91](https://github.com/bead-ai/zeitlich/issues/91)) ([be99ce0](https://github.com/bead-ai/zeitlich/commit/be99ce0c0adbe50694f1bfdc3cd1f5686c7b1e18))
* **subagent:** update sandbox configuration to include proxy property ([953ea78](https://github.com/bead-ai/zeitlich/commit/953ea78ae08e9d26faf1c0b7f923e592e229736e))


### Miscellaneous Chores

* release 0.2.37 ([890bc70](https://github.com/bead-ai/zeitlich/commit/890bc706f0c99538bad19e92014cfaf0733287a0))

## [0.2.36](https://github.com/bead-ai/zeitlich/compare/v0.2.35...v0.2.36) (2026-04-15)

### Bug Fixes

- **daytona:** create parent directories before uploading files ([#87](https://github.com/bead-ai/zeitlich/issues/87)) ([66e6c5f](https://github.com/bead-ai/zeitlich/commit/66e6c5f9910bef7561d5320f699e8f23c375e3b4))

## [0.2.35](https://github.com/bead-ai/zeitlich/compare/v0.2.34...v0.2.35) (2026-04-13)

### Features

- support structured system prompts across providers ([#85](https://github.com/bead-ai/zeitlich/issues/85)) ([58e9f42](https://github.com/bead-ai/zeitlich/commit/58e9f422088aea8d12e4b32b14dfcaf90021a841))

### Miscellaneous Chores

- release 0.2.35 ([7415b56](https://github.com/bead-ai/zeitlich/commit/7415b5681e69fd43de0478cca6aab78883d9d0e0))

## [0.2.34](https://github.com/bead-ai/zeitlich/compare/v0.2.33...v0.2.34) (2026-04-07)

### Features

- enhance subagent sandbox configuration and handling ([#82](https://github.com/bead-ai/zeitlich/issues/82)) ([59b6035](https://github.com/bead-ai/zeitlich/commit/59b60357a499a9b7c40ea28a596a68c0611e1151))

### Miscellaneous Chores

- release 0.2.34 ([34deff1](https://github.com/bead-ai/zeitlich/commit/34deff140303b4ccbb2dddac3e1a96df7db8052e))

## [0.2.33](https://github.com/bead-ai/zeitlich/compare/v0.2.32...v0.2.33) (2026-04-07)

### Features

- switch to streaming + heatbeat when calling models ([#80](https://github.com/bead-ai/zeitlich/issues/80)) ([bd0c685](https://github.com/bead-ai/zeitlich/commit/bd0c6855ca27609712e239f819688e4c47008708))

### Miscellaneous Chores

- release 0.2.33 ([798e9d0](https://github.com/bead-ai/zeitlich/commit/798e9d0846e92a68f39b25350ecd7c524af676ee))

## [0.2.32](https://github.com/bead-ai/zeitlich/compare/v0.2.31...v0.2.32) (2026-04-02)

### Features

- add inline file support to VirtualFileSystem tests ([b0d0657](https://github.com/bead-ai/zeitlich/commit/b0d06573913a6bcc750f9f5fb1b168c8f14b6bf7))
- extract thread message appending from model invocations ([#78](https://github.com/bead-ai/zeitlich/issues/78)) ([85a085d](https://github.com/bead-ai/zeitlich/commit/85a085d509166e12e3870f0a4764bbc30acaf80c))

### Bug Fixes

- virtual fs ctx sharing ([8ab68ae](https://github.com/bead-ai/zeitlich/commit/8ab68ae46796e7efe01b6b491f318ad65261e142))
- wrong naming for virtual fs activities ([fb65156](https://github.com/bead-ai/zeitlich/commit/fb65156ae4b3b9310bbdd1abd86edc4831bc9202))

### Miscellaneous Chores

- release 0.2.32 ([3ac7eef](https://github.com/bead-ai/zeitlich/commit/3ac7eef2573ed503c6d305cf007e1d980d5d7370))

## [0.2.31](https://github.com/bead-ai/zeitlich/compare/v0.2.30...v0.2.31) (2026-03-31)

### Features

- add support for inline skill files in session management ([a21405d](https://github.com/bead-ai/zeitlich/commit/a21405d7ee69a3aa643c7581e7aabccf23941b86))

### Miscellaneous Chores

- release 0.2.31 ([0bc8102](https://github.com/bead-ai/zeitlich/commit/0bc81025aeeb61c9ccd5e6a38a3256441dc505c7))

## [0.2.30](https://github.com/bead-ai/zeitlich/compare/v0.2.29...v0.2.30) (2026-03-31)

### Features

- enhance sandbox creation with resolver context support ([6bdccd6](https://github.com/bead-ai/zeitlich/commit/6bdccd68965690de4e34fcb9b994248f17f74626))
- enhance sandbox creation with resolver context support ([5d7eb61](https://github.com/bead-ai/zeitlich/commit/5d7eb618072b80750097af5c4d5630e99c3ff0ee))
- enhance sandbox creation with resolver context support ([95b715d](https://github.com/bead-ai/zeitlich/commit/95b715d0df3976b4a9cbdc9001375394abba0590))

### Bug Fixes

- ensure options are always defined in onPreCreate hook ([51c5409](https://github.com/bead-ai/zeitlich/commit/51c5409950675abaae7b545c426617255fbe359f))
- make ctx required ([6fee20c](https://github.com/bead-ai/zeitlich/commit/6fee20cca5c4122397da3de7851b5bf844a0d452))

### Code Refactoring

- enhance type safety for sandbox operations and hooks ([a829623](https://github.com/bead-ai/zeitlich/commit/a8296230c63729d71322d464d9aaabbf656051a5))
- streamline sandbox creation options handling ([9c2d2f5](https://github.com/bead-ai/zeitlich/commit/9c2d2f5c863dc1002d972b01b56b6af836b6a3f6))

### Miscellaneous Chores

- release 0.2.30 ([3efa1d3](https://github.com/bead-ai/zeitlich/commit/3efa1d33a9de6ee887cc350b333a876c533547fa))

## [0.2.29](https://github.com/bead-ai/zeitlich/compare/v0.2.28...v0.2.29) (2026-03-31)

### ⚠ BREAKING CHANGES

- the virtual sandbox adapter has been removed and replaced with a built-in virtual filesystem module.

### Features

- implement observability logging for session and tool execution ([d2e7458](https://github.com/bead-ai/zeitlich/commit/d2e74584ddc1768dc78890eca39c2af9b970408f))
- implement observability logging for session and tool execution ([1ccd965](https://github.com/bead-ai/zeitlich/commit/1ccd965b7582a106694d75055f273c22d7125083))

### Code Refactoring

- replace virtual sandbox with built-in virtual filesystem ([#72](https://github.com/bead-ai/zeitlich/issues/72)) ([565bc40](https://github.com/bead-ai/zeitlich/commit/565bc40612271314087f4409f1f39813643b0aa1))

### Miscellaneous Chores

- release 0.2.29 ([cdd46a4](https://github.com/bead-ai/zeitlich/commit/cdd46a4b324b7d4ac3cb6803cf502c1221499c6e))

## [0.2.28](https://github.com/bead-ai/zeitlich/compare/v0.2.27...v0.2.28) (2026-03-26)

### Features

- add `maxBlocks` to `appendCachePoint` and enforce it ([90e0d2a](https://github.com/bead-ai/zeitlich/commit/90e0d2a91072011371bd6e44b90e4a92823b9d7c))
- add E2B sandbox adapter and proxy functionality ([0cadd25](https://github.com/bead-ai/zeitlich/commit/0cadd250186551e3ae0827eb19600c9b210e2bf3))
- add E2B sandbox adapter and proxy functionality ([befbc88](https://github.com/bead-ai/zeitlich/commit/befbc88404a9e8938155b99e2ce1f0e1cd922ce2))
- enhance subagent registration and sandbox state management ([7de25cb](https://github.com/bead-ai/zeitlich/commit/7de25cb56effd1120e6b341e6d12cb9de0897b12))

### Miscellaneous Chores

- release 0.2.28 ([207d73d](https://github.com/bead-ai/zeitlich/commit/207d73d1068c1b14cd0d25079ec71e2330eb8bd0))

## [0.2.27](https://github.com/bead-ai/zeitlich/compare/v0.2.26...v0.2.27) (2026-03-24)

### Features

- add appendCachePoint utility to LangChain index ([0a5f8e0](https://github.com/bead-ai/zeitlich/commit/0a5f8e09283f2329bfb6dd09f8464d50c779a701))
- add hooks support to model invokers and thread managers ([f82503e](https://github.com/bead-ai/zeitlich/commit/f82503ed858d2df1bc387a3eed4794ff399fb5c1))

### Code Refactoring

- enhance thread manager hooks to support additional message types ([0a4262c](https://github.com/bead-ai/zeitlich/commit/0a4262c536ffd8ae74cfd41c925f0ed6f1cac4dd))

### Miscellaneous Chores

- release 0.2.27 ([b5459fa](https://github.com/bead-ai/zeitlich/commit/b5459faa2305618e99061b641830c0e239309d4f))

## [0.2.26](https://github.com/bead-ai/zeitlich/compare/v0.2.25...v0.2.26) (2026-03-23)

### Features

- add support for Anthropic adapter in configuration ([bdc8366](https://github.com/bead-ai/zeitlich/commit/bdc8366f2993394d55e28f330d26154d1525062e))
- add threadKey support for enhanced thread storage management ([6501ef7](https://github.com/bead-ai/zeitlich/commit/6501ef79edd64e7688f575ea75e9487c30269f29))
- enhance threadKey handling in tool router and integration tests ([a132d49](https://github.com/bead-ai/zeitlich/commit/a132d49848014e1c3da01b9711fd522c85f83f34))
- enhance threadKey handling in tool router and integration tests ([fed4ecb](https://github.com/bead-ai/zeitlich/commit/fed4ecb207c995c49cfc90c2db20da3144171301))

### Bug Fixes

- add error handling for sandbox destruction signaling ([29697fb](https://github.com/bead-ai/zeitlich/commit/29697fbe91f1d4883401b449cf15e2c2156e55c2))

### Code Refactoring

- enhance ProviderThreadManager to support generic tool content types ([dd3b9a7](https://github.com/bead-ai/zeitlich/commit/dd3b9a71c13e5d0cc422488e51717dc7496ada7b))
- improve type handling in ProviderThreadManager and related interfaces ([2ae83ce](https://github.com/bead-ai/zeitlich/commit/2ae83ce5dac43d1e9ca1a04b421e40069a1cc6c8))
- update content types to JsonValue for improved flexibility ([63d8c83](https://github.com/bead-ai/zeitlich/commit/63d8c83fa79dda2f49c6a37fe89e333c7e3d0866))

### Miscellaneous Chores

- release 0.2.26 ([524dbac](https://github.com/bead-ai/zeitlich/commit/524dbac768a9edbabacd530f0249e0593e3ed7f1))

## [0.2.25](https://github.com/bead-ai/zeitlich/compare/v0.2.24...v0.2.25) (2026-03-21)

### Features

- add toToolPath method for workspace-relative path resolution ([207363c](https://github.com/bead-ai/zeitlich/commit/207363cae6194ff13d02fc14fde0783f26a060ce))
- enhance path normalization in BedrockSandboxFileSystem ([0d47e7f](https://github.com/bead-ai/zeitlich/commit/0d47e7f0b9c5bf5f4216fba3e0653575b4c5e55e))

### Miscellaneous Chores

- release 0.2.25 ([670420f](https://github.com/bead-ai/zeitlich/commit/670420f125cb7eb04dedfdc7e98ae27ec125ef79))

## [0.2.24](https://github.com/bead-ai/zeitlich/compare/v0.2.23...v0.2.24) (2026-03-20)

### Features

- add adapter for AWS Bedrock sandboxes ([#55](https://github.com/bead-ai/zeitlich/issues/55)) ([932dba0](https://github.com/bead-ai/zeitlich/commit/932dba0cecdb7252256b4ce787cc06a08edbff1d))
- add support for skill references in the session management ([#53](https://github.com/bead-ai/zeitlich/issues/53)) ([62d5e0a](https://github.com/bead-ai/zeitlich/commit/62d5e0acdc60f56a1b8b7b1350665c79d497039b))
- enhance sandbox state management in lifecycle and router ([67f1ac5](https://github.com/bead-ai/zeitlich/commit/67f1ac53135acbe054ded0dc5cdec87e848f9213))

### Code Refactoring

- update session edge case tests and README for thread and sandbox lifecycle changes ([c4b91b4](https://github.com/bead-ai/zeitlich/commit/c4b91b421aaa2eaad582ec98fb88fc54e99d33b9))

### Miscellaneous Chores

- release 0.2.24 ([21b81d2](https://github.com/bead-ai/zeitlich/commit/21b81d28118a8fc95433ecdefee3790ca681f7c8))

## [0.2.23](https://github.com/bead-ai/zeitlich/compare/v0.2.22...v0.2.23) (2026-03-20)

### ⚠ BREAKING CHANGES

- introduces ThreadInit, SandboxInit, SandboxShutdown, and SubagentSandboxShutdown types that replace the scattered thread/sandbox config fields across SessionConfig, WorkflowInput, and SubagentConfig.

### Features

- add getEntryById method to VirtualSandboxFileSystem for file retrieval by unique id ([8063014](https://github.com/bead-ai/zeitlich/commit/806301490f477c8e1dbc926fe6abda6589c5f90a))
- add metadata passthrough from tool handlers and subagent workflows to hooks ([#52](https://github.com/bead-ai/zeitlich/issues/52)) ([452c131](https://github.com/bead-ai/zeitlich/commit/452c131b525f50ea1a0a4be26f9833950f191319))
- fork sandboxes when forking threads ([#54](https://github.com/bead-ai/zeitlich/issues/54)) ([8d4af29](https://github.com/bead-ai/zeitlich/commit/8d4af296765cb57b75419dea9e8b5dadc8007604))
- redesign thread and sandbox lifecycle configuration ([#58](https://github.com/bead-ai/zeitlich/issues/58)) ([c5acdb0](https://github.com/bead-ai/zeitlich/commit/c5acdb0708f684181651f106f4539db4e244b3f5))
- **workflow:** add thread and sandbox continuation support for main agent ([#57](https://github.com/bead-ai/zeitlich/issues/57)) ([a751360](https://github.com/bead-ai/zeitlich/commit/a75136045c5f5a365c1688965bdbe149a9901f05))

### Bug Fixes

- normalise path for daytona fs multi write ([3487cf2](https://github.com/bead-ai/zeitlich/commit/3487cf27c20f9c5522f9c8259c67ffab27d28115))
- update test cases to handle additional parameters in append functions ([e0bfa68](https://github.com/bead-ai/zeitlich/commit/e0bfa6837e67d93be8b7f22e02d3bb85fa36a592))
- update test cases to handle additional parameters in append functions ([ae73102](https://github.com/bead-ai/zeitlich/commit/ae73102ca1dfd8401e66b5598a9b01158daea589))

### Code Refactoring

- enhance myAgentWorkflow with thread operations and session management ([1a7af4b](https://github.com/bead-ai/zeitlich/commit/1a7af4b6ae3523e4b76228ba3478b77301741e3a))
- remove ApplicationFailure import and update error handling in runFailureHooks ([85d0297](https://github.com/bead-ai/zeitlich/commit/85d0297b62d1a1e244ce00f77492d95322e94a8c))

### Documentation

- add Skills section to README for agent skills support ([084243e](https://github.com/bead-ai/zeitlich/commit/084243eab163d955f228806ac6fe464dc7310d57))
- update README to clarify adapter usage and integration details ([f0f4bce](https://github.com/bead-ai/zeitlich/commit/f0f4bce9e707be32ce0aa523d9d822ad4da08564))

### Miscellaneous Chores

- release 0.2.23 ([70d3fb5](https://github.com/bead-ai/zeitlich/commit/70d3fb50fda751bb74920eb3a738bb55726098ee))

## [0.2.22](https://github.com/bead-ai/zeitlich/compare/v0.2.21...v0.2.22) (2026-03-17)

### Features

- add `fork` method into Sandbox interface ([#42](https://github.com/bead-ai/zeitlich/issues/42)) ([0713daa](https://github.com/bead-ai/zeitlich/commit/0713daafaa1b14c01d2b2d4c24bf317fa4a1693e))
- add adapter-prefixed thread and sandbox operations for Google GenAI and LangChain ([423862e](https://github.com/bead-ai/zeitlich/commit/423862eab734e002b5c97f883c177b9e1c888d89))
- **sandbox:** update createActivities to support prefixed names for activity functions ([b08acf2](https://github.com/bead-ai/zeitlich/commit/b08acf2f4ae433f523c91c181c10e60141a5d82a))
- **session:** introduce ScopedPrefix type and enhance thread operations for Google GenAI and LangChain adapters ([98c3f12](https://github.com/bead-ai/zeitlich/commit/98c3f12cf937796d7dcbe8cd262a053da62d25a6))
- **subagent:** support function context in SubagentConfig ([#46](https://github.com/bead-ai/zeitlich/issues/46)) ([238826c](https://github.com/bead-ai/zeitlich/commit/238826c3db92deb02b479c4933c6b402b475d0d0))
- update sandbox and thread proxy operations to derive scope from workflow context ([28bc655](https://github.com/bead-ai/zeitlich/commit/28bc655f9bc4a8ac01429dd45224eed58af1b0f3))

### Bug Fixes

- add acts for fork sandboxes ([6c1a606](https://github.com/bead-ai/zeitlich/commit/6c1a6068b4602c14c30b8ac9ceef4aff68544c90))
- tests ([1c86976](https://github.com/bead-ai/zeitlich/commit/1c869767eaa9caab8aef7015ee1dcb75cd2a624f))

### Code Refactoring

- update activity naming convention to prepend adapter prefix and append workflow scope ([1297a8f](https://github.com/bead-ai/zeitlich/commit/1297a8f91f584272e8929072090dfdf8331cd7aa))

### Miscellaneous Chores

- release 0.2.22 ([0dde565](https://github.com/bead-ai/zeitlich/commit/0dde565c9cd3acb8173484313b7a07cc54554607))

## [0.2.21](https://github.com/bead-ai/zeitlich/compare/v0.2.20...v0.2.21) (2026-03-16)

### Features

- use stable workflow ids as message keys ([a5f3c6e](https://github.com/bead-ai/zeitlich/commit/a5f3c6eeb671d8908f42288f6a196eefaabf053c))

### Miscellaneous Chores

- release 0.2.21 ([dba1108](https://github.com/bead-ai/zeitlich/commit/dba11082f641e73e781e3aae59f8b034b19abce9))

## [0.2.20](https://github.com/bead-ai/zeitlich/compare/v0.2.19...v0.2.20) (2026-03-16)

### Features

- **session:** add activity proxy function for tool result handling ([eb66473](https://github.com/bead-ai/zeitlich/commit/eb664739fb753a7ec15ba4656846b3d420d8e8fa))
- **workflow:** introduce configuration for workflow definition ([787d75a](https://github.com/bead-ai/zeitlich/commit/787d75a31ca6d423cef183d23936b1868ea66940))

### Bug Fixes

- minor subagent adjustments ([7947813](https://github.com/bead-ai/zeitlich/commit/79478131dabaece3fbda54a9846a5d18e0c97171))
- remove stateful workDir implementation for daytona ([b2d4404](https://github.com/bead-ai/zeitlich/commit/b2d44046f3ab253cf9c01a136d8c298c2230a005))
- wrong test ([26bc842](https://github.com/bead-ai/zeitlich/commit/26bc8420cbfc0d7dcc55d25018bf049043f54d09))

### Miscellaneous Chores

- release 0.2.20 ([366d695](https://github.com/bead-ai/zeitlich/commit/366d69577ea104de05cc655fb420d6a2c8e993d8))

## [0.2.19](https://github.com/bead-ai/zeitlich/compare/v0.2.18...v0.2.19) (2026-03-13)

### Code Refactoring

- **subagent, tool-router:** enhance dynamic evaluation for properties ([0ef7b8f](https://github.com/bead-ai/zeitlich/commit/0ef7b8f75e8b5913c08b053ef363247e07456492))

### Miscellaneous Chores

- release 0.2.19 ([84479ea](https://github.com/bead-ai/zeitlich/commit/84479eabafdffab3397a352e02754d2958fccb59))

## [0.2.18](https://github.com/bead-ai/zeitlich/compare/v0.2.17...v0.2.18) (2026-03-13)

### Features

- **subagent:** support dynamic evaluation for enabled state ([2b5d0fa](https://github.com/bead-ai/zeitlich/commit/2b5d0faa71334fddb263d09e58d4ca6de0a3b21f))

### Bug Fixes

- getter support for enabled ([be177c2](https://github.com/bead-ai/zeitlich/commit/be177c261d87f0d05cb966140b545a6066c94bbc))

### Miscellaneous Chores

- release 0.2.18 ([c838d34](https://github.com/bead-ai/zeitlich/commit/c838d348a2c4b257be5e9dc403bc0c735fc522d8))

## [0.2.17](https://github.com/bead-ai/zeitlich/compare/v0.2.16...v0.2.17) (2026-03-13)

### Features

- add hasDirectory util for virtual fs ([42bf635](https://github.com/bead-ai/zeitlich/commit/42bf63507a6816f7194d86f3f46f36d0e0c8c5a0))
- add mime type util for virtual fs ([31a88a9](https://github.com/bead-ai/zeitlich/commit/31a88a91a19a9484b25bf15c644d8123d7a7c5d6))
- **subagent:** enhance defineSubagentWorkflow with metadata support ([d207ddd](https://github.com/bead-ai/zeitlich/commit/d207ddd6e0b00b993e2ceb75ce0152e1544986de))
- **subagent:** enhance subagent workflow definition and registration ([b32c626](https://github.com/bead-ai/zeitlich/commit/b32c626ca8e47cea1af8a96c5aeb050030bc6f90))

### Bug Fixes

- add temporal workflwo name ([3e48964](https://github.com/bead-ai/zeitlich/commit/3e48964f836a42ae63c2c38d1520a4dd897e088a))

### Code Refactoring

- **subagent:** update workflow function signature and input handling ([8a04a3f](https://github.com/bead-ai/zeitlich/commit/8a04a3f7319645b005cfcc2e908fa84745cc7725))
- **workflow:** update input handling in defineWorkflow function ([4df94ac](https://github.com/bead-ai/zeitlich/commit/4df94accddbcfd34fbf5b4081d577557d9557874))

### Miscellaneous Chores

- release 0.2.17 ([e2f319b](https://github.com/bead-ai/zeitlich/commit/e2f319b78a7f5931b57119dd12d511c58b9f1f14))

## [0.2.16](https://github.com/bead-ai/zeitlich/compare/v0.2.15...v0.2.16) (2026-03-12)

### Features

- introduce workspaceBase for consistent path resolution in sandboxes ([5066050](https://github.com/bead-ai/zeitlich/commit/5066050b5da27b95cb066e1ff661d736f7ff510a))

### Code Refactoring

- normalize file paths in sandbox file systems ([b61921b](https://github.com/bead-ai/zeitlich/commit/b61921bb0ea1dd125cf3b865883701eefaffb1c8))

### Miscellaneous Chores

- release 0.2.16 ([f39ce8f](https://github.com/bead-ai/zeitlich/commit/f39ce8f94f8c2d07309c6429a7aeeb70c227e755))

## [0.2.15](https://github.com/bead-ai/zeitlich/compare/v0.2.14...v0.2.15) (2026-03-10)

### Code Refactoring

- implement thread forking functionality ([40de4b7](https://github.com/bead-ai/zeitlich/commit/40de4b799f2e983d53fef8c2d9e3766160c38cbd))
- improve subagent registration logic and dynamic configuration ([0213855](https://github.com/bead-ai/zeitlich/commit/0213855086f8dd0d8d36a9fcf1115e32f2080470))

### Miscellaneous Chores

- release 0.2.15 ([2fe046a](https://github.com/bead-ai/zeitlich/commit/2fe046ace301a92873f9c1a3a799c17bc2224e73))

## [0.2.14](https://github.com/bead-ai/zeitlich/compare/v0.2.13...v0.2.14) (2026-03-10)

### Features

- add Daytona adapter support and update dependencies ([42cea4b](https://github.com/bead-ai/zeitlich/commit/42cea4bf2595effa5bc1c91dbd170774f2a230ef))
- add Daytona adapter support and update dependencies ([bebb2c8](https://github.com/bead-ai/zeitlich/commit/bebb2c8c598dd0f4b23e3960f414cb68cc9a6210))
- add Google GenAI adapter for enhanced model invocation and thread management ([d96e15c](https://github.com/bead-ai/zeitlich/commit/d96e15cc633c72d275d85aea3c2184667e3d3af1))
- add sandbox layer ([7f48985](https://github.com/bead-ai/zeitlich/commit/7f489853fce569807f02a763b73adf047b3a7afa))
- cleaner langchain thread id ([fa255e7](https://github.com/bead-ai/zeitlich/commit/fa255e7f24f5ea8fa7d3ce59040c4596d8d60865))
- export fileEntriesToTree function from virtual sandbox module ([96b72d2](https://github.com/bead-ai/zeitlich/commit/96b72d2bc306615aed8767bcdf18511197370a32))
- introduce new type definitions for tool router, subagent, model, session, and state management ([0d70680](https://github.com/bead-ai/zeitlich/commit/0d70680450c90a08cabc7b88430e4637db0f0f1f))
- introduce thread management adapters for Google GenAI and LangChain ([9b15d3a](https://github.com/bead-ai/zeitlich/commit/9b15d3a0e96c5d1879825fb174bf8625707a8cc6))
- refactor FileSystemSkillProvider to use sandbox filesystem abstraction ([d3a5f81](https://github.com/bead-ai/zeitlich/commit/d3a5f81dd86bfdaeded8a81937948fbc2adc72fc))
- remove agent name requirement for queries ([1d01342](https://github.com/bead-ai/zeitlich/commit/1d0134227b0b2a903120e3bae9429544e28cc3fc))

### Bug Fixes

- generic file entry ([e462e13](https://github.com/bead-ai/zeitlich/commit/e462e1384a6585a8d8e42ad141d01cbb1028df07))
- thread ids ([f908b1d](https://github.com/bead-ai/zeitlich/commit/f908b1df0bf4c256f6725d30ac984eb87ff192d8))

### Code Refactoring

- add virtual sandbox adapter exports ([e0f3f82](https://github.com/bead-ai/zeitlich/commit/e0f3f820c7cead4e35ddbcf6d5d8c1d1c00e25eb))
- add withSandbox wrapper ([2b70f86](https://github.com/bead-ai/zeitlich/commit/2b70f865191096458c4a303a94cf92a139b6ecab))
- cleanup types ([554e132](https://github.com/bead-ai/zeitlich/commit/554e13274996caededa8b26f8e150427a14c13a3))
- consolidate tool execution hooks and update type definitions ([88ba405](https://github.com/bead-ai/zeitlich/commit/88ba4051677d9988f4e918b4bd0c8eae3073b255))
- enhance return type structure in withVirtualSandbox function ([6e82e8f](https://github.com/bead-ai/zeitlich/commit/6e82e8fbfdfc8b5575f99a7d7e72cf75779a518a))
- enhance sandbox provider and manager type definitions ([e5bcd20](https://github.com/bead-ai/zeitlich/commit/e5bcd203bb8a44951b10c4301414b4d76fc810a3))
- enhance subagent type definitions for improved response handling ([4b5cbc7](https://github.com/bead-ai/zeitlich/commit/4b5cbc7e33bb85ed76864446c776d6ed6bd1e5bf))
- enhance tool call processing with pre and post hooks ([4d62bff](https://github.com/bead-ai/zeitlich/commit/4d62bffadb27f40573bedea2d8626902853bb403))
- enhance type safety in createRunAgentActivity and withParentWorkflowState ([31cc08c](https://github.com/bead-ai/zeitlich/commit/31cc08c783310146eb03840b1732785e8d98bd38))
- enhance virtual sandbox functionality ([093e0d2](https://github.com/bead-ai/zeitlich/commit/093e0d22563cac47d12e847022fe356c765fc5b0))
- enhance virtual sandbox type definitions ([75d4322](https://github.com/bead-ai/zeitlich/commit/75d43225f1e2759190dde022ab51edb32426728e))
- extend error handling by inheriting from ApplicationFailure ([6cce6d7](https://github.com/bead-ai/zeitlich/commit/6cce6d7a93a9f86df7b28406da9be9245641bc23))
- generalize fileEntriesToTree function to accept any FileEntry type ([9d4ca8f](https://github.com/bead-ai/zeitlich/commit/9d4ca8f235e6f4df77c8ebfe41c75af646dd2f3d))
- improve type definitions in Daytona sandbox provider and manager ([e4a443b](https://github.com/bead-ai/zeitlich/commit/e4a443b698be6af7f411bf81476536cc63377f4b))
- improve type definitions in withVirtualSandbox function ([6ab6b1c](https://github.com/bead-ai/zeitlich/commit/6ab6b1cbf33cebc3c1c9d2323622a418c0c785d9))
- move fs ([f1d5121](https://github.com/bead-ai/zeitlich/commit/f1d512145968191995a096783a16b09cb7b0dd73))
- move to router ([b32997d](https://github.com/bead-ai/zeitlich/commit/b32997d9e91a6df6c89247d34197df23c77f982f))
- remove FileSystemSkillProvider export from index.ts ([c306a93](https://github.com/bead-ai/zeitlich/commit/c306a93f121461d11fc25bc32f4e3a18c568d901))
- rename and update applyTreeMutations to applyVirtualTreeMutations ([f4c9e12](https://github.com/bead-ai/zeitlich/commit/f4c9e1259d3145826ce78bcf708a593dc9ce0301))
- rename sandbox implementations and enhance type definitions ([0c36722](https://github.com/bead-ai/zeitlich/commit/0c367226ebd6a65bbab8be4bc4176f3b4f38ce7a))
- rename VirtualSandbox and update type definitions ([2db7517](https://github.com/bead-ai/zeitlich/commit/2db751723d668d116bd2849e5c361d78ca7877de))
- reorganize FileSystemSkillProvider export ([ccaa7fe](https://github.com/bead-ai/zeitlich/commit/ccaa7fe7f205bf868ea39a2de6470e645e05bb89))
- replace createRunAgentActivity with withParentWorkflowState ([5e14c18](https://github.com/bead-ai/zeitlich/commit/5e14c18be1c16843275232710a9f31a409e47fea))
- replace withParentWorkflowState with createRunAgentActivity ([00e2f0c](https://github.com/bead-ai/zeitlich/commit/00e2f0c480d5cc793d6441ab03b60d59d4af3843))
- sandbox more generic ([6c72fdf](https://github.com/bead-ai/zeitlich/commit/6c72fdf830c3efe08adb7c3f92997e602d51bc80))
- simplify DaytonaSandboxProvider by removing sandbox caching ([310beca](https://github.com/bead-ai/zeitlich/commit/310beca76ee9d26934c7cc0f7214c4c7d30d147e))
- simplify model type definitions in LangChain adapter ([3cfcc1e](https://github.com/bead-ai/zeitlich/commit/3cfcc1e4981d6d2aa699d4be3048ebe27d184502))
- structure ([6d9e0cd](https://github.com/bead-ai/zeitlich/commit/6d9e0cdcaba8b2a5cc8fd5e1044b415e141705d8))
- update Bash handler to use SandboxManager directly ([3f854f0](https://github.com/bead-ai/zeitlich/commit/3f854f0569f10e4614886bbc5aed8150b3c02635))
- update fileEntriesToTree function to use more specific type for entries ([c84be09](https://github.com/bead-ai/zeitlich/commit/c84be09569b8186ce2de799a07a35eef54ebfbca))
- update README and CONTRIBUTING files for improved clarity and structure ([06a7cf2](https://github.com/bead-ai/zeitlich/commit/06a7cf2d190a3be8383adfc6d91cf1e2f7e14fce))
- update session type definitions and improve return types ([d94c6dc](https://github.com/bead-ai/zeitlich/commit/d94c6dc559bdad9a8737a477f56e647100d0b402))

### Documentation

- add AGENTS.md with Cursor Cloud setup instructions ([#25](https://github.com/bead-ai/zeitlich/issues/25)) ([ad50f4c](https://github.com/bead-ai/zeitlich/commit/ad50f4c348fae1588e9ab501ccc69927cfef29f1))

### Miscellaneous Chores

- release 0.2.14 ([1fc218b](https://github.com/bead-ai/zeitlich/commit/1fc218bb83183538fb06918ecceef873abae4680))

## [0.2.13](https://github.com/bead-ai/zeitlich/compare/v0.2.12...v0.2.13) (2026-03-04)

### Code Refactoring

- update ToolMessageContent type to use MessageContent for improved flexibility ([3dd7af6](https://github.com/bead-ai/zeitlich/commit/3dd7af64a7ee7ad8e4ab6f682155a61413fa9fca))

### Miscellaneous Chores

- release 0.2.13 ([b415fe1](https://github.com/bead-ai/zeitlich/commit/b415fe1657b6e7fc7407a95a67d52e9c39a7e388))

## [0.2.12](https://github.com/bead-ai/zeitlich/compare/v0.2.11...v0.2.12) (2026-03-04)

### Features

- add provider specific adapters ([2c2ca6d](https://github.com/bead-ai/zeitlich/commit/2c2ca6dbdd0e798b3b61aad43252c833cb11dbcb))
- add workflow state query helper and update invokeModel parameters ([5ea8275](https://github.com/bead-ai/zeitlich/commit/5ea8275a8626d6336f225e8eaf528aa2b1003209))
- enhance thread management with existence checks ([5047721](https://github.com/bead-ai/zeitlich/commit/50477219eff028a52379e9f0c700149aa27f398b))
- implement thread continuation support in subagent workflows ([0dbef0b](https://github.com/bead-ai/zeitlich/commit/0dbef0bb6b59b45d0cf2600ed3be79079e49c64c))
- make threadId optional in session configuration ([048f545](https://github.com/bead-ai/zeitlich/commit/048f5454776215cbe40dfb068af6094ff8946c85))

### Bug Fixes

- improve type safety in workflow function ([d3656f0](https://github.com/bead-ai/zeitlich/commit/d3656f017079290430e2e01e9e267335b1081493))
- only one activity call needed to start a thread ([6fa83de](https://github.com/bead-ai/zeitlich/commit/6fa83dea31223720644e037ba4df83177479095d))
- update workflow type to return specific ToolHandlerResponse ([4295fd3](https://github.com/bead-ai/zeitlich/commit/4295fd3b2e3c49a7815c03346dbcf98866e2394f))

### Code Refactoring

- destructure LangChain adapter for improved readability and maintainability ([3bd32e9](https://github.com/bead-ai/zeitlich/commit/3bd32e92ef3478e4c73c2a4f019f83a6aabe0590))
- enhance createSubagentTool return type for clarity ([1f59dbf](https://github.com/bead-ai/zeitlich/commit/1f59dbfbe7ad8d914dc1eead612b6faab6d746d7))
- integrate createRunAgentActivity for improved tool management ([9ae6ed0](https://github.com/bead-ai/zeitlich/commit/9ae6ed0d21f1a0f4e73c248b807a325957ca57cb))
- rename langchain paths to adapters for consistency ([0301fea](https://github.com/bead-ai/zeitlich/commit/0301fea986cc8766e91652006cbb233f6b35f53e))
- streamline model invocation and enhance framework-agnostic interfaces ([10d750a](https://github.com/bead-ai/zeitlich/commit/10d750a6eb6cbb9565c350701ba4eaabc5c09b42))
- unify LangChain adapter for streamlined model invocation and thread management ([dcebbc6](https://github.com/bead-ai/zeitlich/commit/dcebbc650f81a3b2a75c9e51436ab9205d179b55))
- update ModelInvoker to utilize full agent state for improved tool management ([357bb79](https://github.com/bead-ai/zeitlich/commit/357bb795bc5c16260b625ee19eb5f535e7ed81af))

### Documentation

- align docs with latest changes ([e1efe2b](https://github.com/bead-ai/zeitlich/commit/e1efe2b3ffce2802936c3f08aba758464ea81303))
- update import paths for LangChain model invoker ([be5c6b0](https://github.com/bead-ai/zeitlich/commit/be5c6b0a3dde3fda79f38bdbe0cac2cb920ad154))
- update reaqdme order ([655fbaa](https://github.com/bead-ai/zeitlich/commit/655fbaaeb7a671abd5d30d340673ea05345b2493))

### Miscellaneous Chores

- release 0.2.12 ([a5c5c0a](https://github.com/bead-ai/zeitlich/commit/a5c5c0add81daaddd3e1412ff1fbec17836152ab))

## [0.2.11](https://github.com/bead-ai/zeitlich/compare/v0.2.9...v0.2.11) (2026-03-03)

### Features

- add agent query and update name helpers ([9fde6aa](https://github.com/bead-ai/zeitlich/commit/9fde6aa2e94a92b4a78a6df357b15206ca23953a))
- add idempotent message appending with Redis Lua script ([fbdbff5](https://github.com/bead-ai/zeitlich/commit/fbdbff5dfcd83dd6c3208129a01741052041a4ef))
- implement SKILL.md file parser ([db6067a](https://github.com/bead-ai/zeitlich/commit/db6067a8021d8f2dc6d9b7615e390d0404ac0b3d))

### Bug Fixes

- cleanup build in tool prompts ([134ed46](https://github.com/bead-ai/zeitlich/commit/134ed463aebf5acca780a0f4e18aad17484f3019))
- return ActivityToolHandler from createAskUserQuestionHandler ([#20](https://github.com/bead-ai/zeitlich/issues/20)) ([a86732b](https://github.com/bead-ai/zeitlich/commit/a86732b8aa173cd29da3e7e92d3885d5723684e1))

### Miscellaneous Chores

- release 0.2.10 ([6923bd2](https://github.com/bead-ai/zeitlich/commit/6923bd29f37ccbb2080f1ea04110600d8dd853f3))
- release 0.2.11 ([20acc6b](https://github.com/bead-ai/zeitlich/commit/20acc6b40c7796fe05427b5db5402ebc8e3ef3cb))

## [0.2.9](https://github.com/bead-ai/zeitlich/compare/v0.2.8...v0.2.9) (2026-02-24)

### Bug Fixes

- fix dynamic subagent enabled flag ([a80458c](https://github.com/bead-ai/zeitlich/commit/a80458c57fd4a73401aa7274ac6804d68bb69946))

### Miscellaneous Chores

- release 0.2.9 ([a18fd51](https://github.com/bead-ai/zeitlich/commit/a18fd51b8d3d57ec2dd916b345f831b4c26ae529))

## [0.2.8](https://github.com/bead-ai/zeitlich/compare/v0.2.7...v0.2.8) (2026-02-23)

### Code Refactoring

- enable dynamic tool choice ([54706df](https://github.com/bead-ai/zeitlich/commit/54706df3b055ad6a91773c45f9ecc34acc1ec443))
- replace usage structure with TokenUsage interface for consistency ([ecced84](https://github.com/bead-ai/zeitlich/commit/ecced84c6c0125c8a77d1423c5a2327335a97ced))

### Miscellaneous Chores

- release 0.2.8 ([93d36a0](https://github.com/bead-ai/zeitlich/commit/93d36a02e5d0b22268862c77c12bed5a0bae2d16))

## [0.2.7](https://github.com/bead-ai/zeitlich/compare/v0.2.6...v0.2.7) (2026-02-19)

### Features

- add ability to request and add external input ([d00917e](https://github.com/bead-ai/zeitlich/commit/d00917ef70366385975e8efc3b31cbd5f6021522))

### Miscellaneous Chores

- release 0.2.7 ([576658b](https://github.com/bead-ai/zeitlich/commit/576658b1a204573edee08a20e9999b4fd784356d))

## [0.2.6](https://github.com/bead-ai/zeitlich/compare/v0.2.5...v0.2.6) (2026-02-17)

### Bug Fixes

- add missing appendSystemMessage method ([fc5bb99](https://github.com/bead-ai/zeitlich/commit/fc5bb998d071b81695eee06faf1cfc8f12801046))

### Miscellaneous Chores

- release 0.2.6 ([61bc60a](https://github.com/bead-ai/zeitlich/commit/61bc60a49b42609adc4f96c179531fe82e747f0f))

## [0.2.5](https://github.com/bead-ai/zeitlich/compare/v0.2.4...v0.2.5) (2026-02-17)

### Documentation

- Add DeepWiki badge to README ([b887efb](https://github.com/bead-ai/zeitlich/commit/b887efb1b48537c062434ca945b9943d0670b12e))
- update docs to align with recent changes ([#15](https://github.com/bead-ai/zeitlich/issues/15)) ([2bd1e37](https://github.com/bead-ai/zeitlich/commit/2bd1e3782958440a515af844f42af01d05a83cea))

### Miscellaneous Chores

- release 0.2.5 ([c7ab91d](https://github.com/bead-ai/zeitlich/commit/c7ab91d8f1ffb8bd5c37e89472a6b9a5dc17e03d))

## [0.2.4](https://github.com/bead-ai/zeitlich/compare/v0.2.3...v0.2.4) (2026-02-12)

### Code Refactoring

- enhance task handler type safety and structure ([a95cdce](https://github.com/bead-ai/zeitlich/commit/a95cdce52b0fc4d2757ff467d3ae9321ead1ee73))
- move parseToolCalls into model call to avoid additional activity turn ([afe7b28](https://github.com/bead-ai/zeitlich/commit/afe7b2837ac7c2cd34d684568299921b71d320de))
- rename task tool to subagent tool ([25a50a5](https://github.com/bead-ai/zeitlich/commit/25a50a548e550bd9ad6030b88c359ea308d60e48))

### Miscellaneous Chores

- release 0.2.4 ([f4369d8](https://github.com/bead-ai/zeitlich/commit/f4369d8a813d2b52bee1a753d5a1389c2f1fab2a))

## [0.2.3](https://github.com/bead-ai/zeitlich/compare/v0.2.2...v0.2.3) (2026-02-11)

### Miscellaneous Chores

- release 0.2.3 ([0b21d1e](https://github.com/bead-ai/zeitlich/commit/0b21d1eeb7bf13ee4ab8f2026d4e2a721de827f6))

## [0.2.2](https://github.com/bead-ai/zeitlich/compare/v0.2.1...v0.2.2) (2026-02-10)

### Miscellaneous Chores

- improved interfaces and types ([#10](https://github.com/bead-ai/zeitlich/issues/10)) ([58dcfff](https://github.com/bead-ai/zeitlich/commit/58dcfffc0acfa0ddb008c3c63c5355e9b5251607))

## [0.2.1](https://github.com/bead-ai/zeitlich/compare/v0.2.0...v0.2.1) (2026-02-06)

### Features

- extend bashTool options, make `fs` required at least ([673e69b](https://github.com/bead-ai/zeitlich/commit/673e69bf3215cde873bebc2881876da9f7079f16))
- increase max string length in BashTool 10-&gt;50mb ([87ceaf8](https://github.com/bead-ai/zeitlich/commit/87ceaf89800b163505f517a5ee7c62be4ed59037))

### Miscellaneous Chores

- release 0.2.1 ([f46b643](https://github.com/bead-ai/zeitlich/commit/f46b6434de92babb703640149915647484b40763))

## [0.2.0](https://github.com/bead-ai/zeitlich/compare/v0.1.1...v0.2.0) (2026-02-06)

### Features

- add support to pass `BashOptions` to Bash tool ([5e8e674](https://github.com/bead-ai/zeitlich/commit/5e8e6742244f61ea5b41e2049148868b716f1067))
- add task management tools ([03c1c5a](https://github.com/bead-ai/zeitlich/commit/03c1c5a7b8430c496d1a197044c877263256a660))
- mvp Bash tool ([697c20c](https://github.com/bead-ai/zeitlich/commit/697c20c8c47bea536f268a4eef788bc305b93996))

### Bug Fixes

- add empty schema for task list tool ([1dc0041](https://github.com/bead-ai/zeitlich/commit/1dc00411a92f8fe2b4d6e270e4807dc8dedfc795))

### Code Refactoring

- add tasks to state store ([82e3b19](https://github.com/bead-ai/zeitlich/commit/82e3b1985bf64b526f006d1073df1fa9dbf37a38))
- enforce context requirement in tool handlers ([428f84c](https://github.com/bead-ai/zeitlich/commit/428f84cd071b4197b9e53d3fd875eb98da2e1030))
- enhance file handling with database integration ([8190003](https://github.com/bead-ai/zeitlich/commit/81900033dfe41d7578252441c5ec2d56df0b1b65))
- enhance file node structure and tool handler type definitions ([3157bab](https://github.com/bead-ai/zeitlich/commit/3157bab43f35b095d434ddc7b2097ecc43da7e4a))
- enhance session management with subagent support ([2a28789](https://github.com/bead-ai/zeitlich/commit/2a28789c7a0ea50355f14e2f1d43a584c8b3e636))
- enhance tool handler context and update file operations ([dbc4c70](https://github.com/bead-ai/zeitlich/commit/dbc4c7024800473de095fb2a91b5cbc1df606765))
- in bashTool, allow only argument instead of ([84e0817](https://github.com/bead-ai/zeitlich/commit/84e08173f53b61eccef38b578018956b4e3d4f11))
- in bashTool, allow only `fs` argument instead of `bashTools` ([0c0c484](https://github.com/bead-ai/zeitlich/commit/0c0c484e78084f877c89ea3e287bd9a4258a8db9))
- move tool scharing into state update call ([513daa2](https://github.com/bead-ai/zeitlich/commit/513daa27a1724991d332815cf66c3932907ede88))
- simplify agent invocation and enhance tool management in workflows ([4ae1cb6](https://github.com/bead-ai/zeitlich/commit/4ae1cb60c479a9043a295e34dbaf5f6a95f231cf))
- simplify agent state manager configuration ([54a4f11](https://github.com/bead-ai/zeitlich/commit/54a4f1147cc5c1d76ca4dab7a5425125e5b5170b))
- update file handling and tool interfaces for dynamic file trees ([177b63b](https://github.com/bead-ai/zeitlich/commit/177b63b283f42ad704b898bcec6c83dc97f24b18))
- update file tree generation to use optional config ([1117e9f](https://github.com/bead-ai/zeitlich/commit/1117e9f12c5983cf2da1fdd05225e47039b024c1))
- update tool imports and enhance tool-router structure ([e76cba5](https://github.com/bead-ai/zeitlich/commit/e76cba5dfe9ac19286846b7c31198bd7f20388f5))

### Documentation

- add release readme ([b62cd60](https://github.com/bead-ai/zeitlich/commit/b62cd6000ae695fc93114f81307d73c74c96590d))

## [0.1.1](https://github.com/bead-ai/zeitlich/compare/v0.1.0...v0.1.1) (2026-02-03)

### Bug Fixes

- configure release-please tag format ([64f745b](https://github.com/bead-ai/zeitlich/commit/64f745b73f17700780ceeb99db47587ee03380a6))

## [0.1.0](https://github.com/bead-ai/zeitlich/releases/tag/v0.1.0) - Initial Release

### Features

- Initial release of zeitlich - an opinionated AI agent implementation for Temporal
- Core session management with `Session` class
- Built-in tools: read, write, edit, glob, grep, task, ask-user-question
- Redis-based state management for durable execution
- Subagent support for parallel task execution
- LangChain integration for model invocation
