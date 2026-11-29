# Gateway 网络路径与失败状态修复计划

> 执行前提：Owner 已确认“默认跟随本机网络”，并要求开始执行。只在专属仓内 worktree 修改；不切换本机代理、DNS、网卡或路由。

## 目标与设计边界

修复上游检查和清日志的失败可诊断性，避免失败仍显示为当前成功，并让 Codex 配置页准确表达所读数据的范围。默认出站网络跟随 Windows 当前系统代理/PAC、系统解析器、系统路由与 VPN/TUN；不修改主机网络设置，也不新增手动代理配置。Electron 会按每个上游 URL 解析系统代理：DIRECT 保留现有固定到已批准 IP 的 Node 请求，代理/PAC/WPAD 路径使用 Electron 原生网络层。系统代理或 PAC 明确授权的 DIRECT 回退可能自行解析上游域名，这是系统代理信任边界。

上游连接只在已校验的系统 DNS 候选地址中进行有界重试；错误只返回安全类别、必要的 HTTP 状态和可执行提示，不输出密钥、授权头、响应正文或本机敏感路径。Codex 页面显示最近读取的配置文件快照及读取时间，不声称运行中的 Codex 已加载该快照。清日志遇到 Windows 短暂文件占用时有界重试；永久失败返回脱敏且具体的存储类别。

## 文件职责与改动范围

- `packages/shared/src/destination-policy.mjs`：保留系统解析与 DNS 安全策略；测试保护代理/TUN 分配地址不被替换成公共 DNS，并定义多地址候选。
- `services/local-control/src/server.mjs`：上游模型列表请求的多地址有界尝试、HTTP/传输错误分类、最近检查状态持久化；清日志错误映射。
- `packages/shared/src/config-store.mjs`：仅对安全的短暂 Windows 文件复制占用做有限重试，其他错误原样上抛。
- `apps/desktop/electron/upstream-test-ipc.cjs` 与相关类型/数据映射：把安全错误类别转成用户可理解的状态。
- `apps/desktop/src/pages/UpstreamsPage.tsx`：测试失败后刷新运行时结果，避免仍显示旧的绿色连接状态。
- `apps/desktop/electron/main.cjs` 与 `apps/desktop/electron/control-api-errors.cjs`：读取清日志错误类别并返回脱敏提示。
- `apps/desktop/src/data/workspace-client.ts`、`apps/desktop/src/data/fixtures.ts` 与类型：在运行时和浏览器示例中呈现“跟随本机网络”策略；将上游最近检查结果与最近成功模型分开表达。
- `apps/desktop/electron/codex-config-service.cjs`、`apps/desktop/src/components/CodexStatusPanel.tsx`：加配置读取时间并标明是磁盘快照，不等同于运行进程状态。
- 相邻测试：`tests/runtime/{destination-policy,control-server,config-store,upstream-test-ipc,control-api-errors,codex-config}.test.mjs` 和 Desktop 对应的页面/组件/数据客户端测试。
- 任务合同、本计划与脱敏证据仅放各自授权路径。

## 验收边界

1. 默认策略遵循 Windows 当前系统代理/PAC、系统 DNS、路由和透明隧道；不替换 DNS，也不修改主机网络设置。
2. 直连候选地址按单次总时限尝试；网络层失败可尝试下一个已批准地址，不能因收到确定的上游 HTTP 认证/业务错误而隐式重放。PAC 明确授权的 DIRECT 回退由 Electron 系统代理层执行。
3. 上游最近一次失败不能呈现为当前“已连接”；最后一次成功模型可以保留，但必须标为历史/过期信息。
4. 已知上游 HTTP 状态与 DNS、连接、TLS、代理解析/连接/认证、超时、响应格式错误区分；错误信息无凭证、正文或绝对本机路径。
5. 清日志短暂文件锁只进行有限重试；永久存储错误提供稳定的安全错误码/提示，日志记录没有被错误地报告为已删除。
6. Codex 配置面板明确区分文件快照、读取时间与正在运行的客户端状态。
7. 相关 Runtime/Desktop 测试与 Desktop 构建通过；真实 Provider/模型 API 调用、现场原始错误日志、主机网络切换验证和 Owner 最终验收均单独记为 NOT_RUN，除非后续得到明确授权并产生新证据。
8. 专属 PR 只包括本任务更改；不合并、不发布、不更新版本、不更改主工作树或 PR #30。

## 实施步骤（测试先行）

### 1. 基线与取证

- [x] 确认 worktree 基于 `master@c7d1e73933891b1cc84af2cd9af25e74a394524d`，记录干净状态。
- [x] 运行目标 Runtime 测试和 Desktop 目标测试的基线；安装锁文件指定依赖时只使用 `npm ci`，不改锁文件。
- [x] 把系统网络发现、控制 API 清日志调用链、配置存储写入、Codex 状态读取链记录为脱敏事实。

### 2. 系统网络策略与上游状态

- [x] 新增 failing tests：代理分配的 `198.18.0.0/15` 地址保留为系统解析结果；不调用外部 DNS；候选 IP 使用同一个总截止时间。
- [x] 新增 failing tests：区分上游 HTTP 状态与 DNS/TCP/TLS/超时；HTTP 401/业务响应不重放；网络故障才尝试下个地址。 最终另以 300ms 注入时限验证多地址共用单次截止时间。
- [x] 新增 failing tests：成功后失败会记录最新失败；页面列表不沿用“当前已连接”，模型发现保留为上次成功时间。
- [x] 实现最小变更并运行 destination/control/upstream IPC + Upstreams Desktop 聚焦测试。

### 3. 清空日志存储失败

- [x] 对配置备份临时 `EBUSY` 增加可控重试测试；另由现有持久写失败测试确认旧配置完整且锁被释放。
- [x] 在 Local Control 测试中注入存储失败，验证安全错误类别/HTTP 状态，不泄露文件名和底层错误正文。
- [x] 在 Electron IPC 测试/可抽取单元测试中确认用户收到可操作提示；运行日志页失败态回归。

### 4. Codex 配置快照与设置说明

- [x] 加 failing tests：状态包含文件读取时间；面板说明“磁盘最近读取内容”不证明 Codex 进程已重载。
- [x] 验证设置数据准确说明默认跟随系统代理/PAC、DNS、路由和 TUN，不呈现手动代理配置。
- [x] 运行 Codex 面板、Settings 数据和页面聚焦测试，检查窄宽度文案换行。

### 5. 全量验证与交付

- [x] 运行完整 Runtime 测试、完整 Desktop 测试、TypeScript/生产构建和 `git diff --check`。
- [x] 审阅错误码、日志和证据，确认没有凭证、响应正文或用户专属网络信息。
- [x] 记录尚未复现的现场问题、外部调用边界和独立审查状态；revision 9 的独立只读审查为 PASS。
- [x] 已提交并推送 `e7f84e8`，创建专属 PR #31（目标 `master`）；PR 当前 OPEN，未合并、不发布。

## 风险与回退

- 系统 DNS 返回的虚拟/特殊地址不能在不理解隧道语义时一律拦截或替换；安全策略必须仍阻止真正的 loopback、私网和混合地址误连。
- 日志清理属于写操作，只在 Owner 点击后发生；测试只用临时目录和内存注入，绝不清理真实日志。
- 失败状态增加字段时兼容旧配置：旧记录只作为“状态未知/历史成功”，不得推断为刚刚可用。
- 回退只撤销本分支提交或关闭 PR；保留其它 worktree、PR、运行时数据、配置和主机网络设置。

### 6. 代理策略与 Electron 请求适配器（Owner 修订 5）

**Files:** Create packages/shared/src/system-proxy-policy.mjs; create apps/desktop/electron/system-network-transport.mjs; create tests/runtime/system-proxy-policy.test.mjs; create tests/runtime/system-network-transport.test.mjs.

**Interface:** resolveSystemProxyRoute(proxyRules) returns direct or proxy and throws code invalid_proxy_configuration for empty/unknown directives. createSystemNetworkTransport({session, net, resolveSystemProxyRoute}) returns resolveRoute(url, timeoutMs, signal) and request(url, {method, headers, body, timeoutMs, signal}); inject the parser from resources/runtime/packages so the app.asar module never imports a source-tree-relative package. request returns a Web Response; checkConnectivity(url, addresses, timeoutMs, signal, directCheck) probes proxy TCP/TLS or approved direct addresses without making an HTTP model/API call. Both use the supplied Electron Session policy, reject redirects, and keep abort/cancel wired through responses.

System proxy/PAC resolution itself is capped at 15 seconds, independent of the existing longer provider response-header deadline. The provider request still uses the existing header and total request deadlines.

- [x] Write failing proxy-directive tests for DIRECT, PROXY, HTTPS, SOCKS4/5, ordered proxy fallback, and malformed rules.
- [x] Write failing transport tests for per-URL resolution, isolated Session use, request options/body, streamed response, timeout, abort, proxy error, and redirect rejection.
- [x] Implement the ESM policy helper and Electron net adapter; pass only sanitized error categories to callers.

### 7. Runtime integration and truthful settings

**Files:** Modify apps/desktop/electron/runtime-supervisor.cjs, services/local-control/src/server.mjs, services/gateway/src/server.mjs, apps/desktop/src/pages/SettingsPage.tsx, tests/runtime/control-server.test.mjs, tests/runtime/gateway-server.test.mjs, apps/desktop/src/pages/SettingsPage.test.tsx, apps/desktop/src/components/CodexTabs.tsx, apps/desktop/src/components/CodexDirectPanel.tsx, apps/desktop/src/pages/CodexPage.test.tsx.

**Interface:** Both service constructors accept optional systemNetworkTransport. When present, each resolves the route for the exact upstream URL. A top-level DIRECT result invokes the existing approved-address-pinned Node transport. A proxy/PAC chain invokes Electron net, which follows the entire system PAC result including a configured DIRECT fallback; that PAC fallback may independently resolve the hostname and is an explicit system-policy trust boundary. Resolver/proxy errors are safe; no app-level fallback is invented. Without an Electron transport, Node CLI behavior remains unchanged.

- [x] Add failing service tests proving top-level DIRECT retains the pinned address and proxy routing calls the system transport instead of Node direct; proxy recovery checks only transport connectivity and sends no model/API probe.
- [x] Add tests proving proxy-only failures are not retried as direct requests, while a PAC-declared DIRECT fallback is honored by Electron net and remains distinguishable from an app-level retry.
- [x] Initialize a separate in-memory Electron Session with system proxy mode and inject its transport into both upstream test and Gateway request services.
- [x] Keep local destination validation before sending; bound DNS preflight, proxy resolution, credential lookup and request headers by the existing total deadline; cancel stalled DNS/proxy work when the caller disconnects. Preserve Gateway response streaming and reject redirects.
- [x] Update Settings copy and test to say the Desktop runtime follows Windows system proxy/PAC plus system DNS/routes/TUN, without editing those host settings. Change Codex selection/profile badges from live-active wording to file-configured wording.

### 8. 本机代理 smoke、全量验证与 PR 更新

**Files:** Create tests/runtime/system-proxy-electron-smoke.cjs; update docs/tasks/network-policy-2026-11-29-contract.json, this plan, and docs/tasks/evidence/network-policy-2026-11-29/**.

- [x] Run Electron PAC smoke against loopback proxy-only, PAC-authorized DIRECT fallback, and a real top-level DIRECT request using an isolated Session; assert all traffic stays on loopback and redirects are rejected. PAC's explicit DIRECT fallback is trusted system behavior and is not pinned to the preflight DNS result.
- [x] Run complete Runtime and Desktop tests, Desktop production build, whitespace checks, and an independent branch review. Verify the packaged module imports its proxy parser from resources/runtime/packages rather than an app.asar-relative source path.
- [x] Record that CC Witch is comparative user evidence only; original upstream 502 and original log-clear 500 remain unreproduced unless new evidence proves otherwise.
- [x] Update PR #31 and push the authorized task branch; do not merge or release.


### 9. 版本 1.1.16 与本地 Desktop 测试版（Owner 修订 10）

范围：只把 Cx-Routing Gateway 版本从 1.1.15 升到 1.1.16。构建 Windows x64 Portable，并保留 unpacked 目录用于 smoke；测试版仅放到 <Desktop>/Cx-Routing Gateway Test 1.1.16 20261129。不合并 PR #31、不创建 GitHub/正式版发布、不动主工作树。

数据隔离：桌面启动器将 CXRG_USER_DATA_DIR 和 CODEX_HOME 都指向该新目录内单独创建的测试配置目录；不拷贝、不读取、不迁移现有用户数据、密钥、请求日志或 Codex 配置。启动器还为测试版指定独立本机端口，减少与 1.1.15 共存时的冲突。

执行与验收：

- [x] 再确认新 Desktop 目录及唯一构建输出目录都不存在；记录现有 Portable 和既有测试目录文件哈希，不启动、不改写这些旧文件。
- [x] 将 Desktop package/package-lock、electron-builder buildVersion、Settings 测试及本地 release verifier 固定断言统一更新为 1.1.16；运行版本相关聚焦测试。
- [x] 运行完整 Runtime 和 Desktop 测试、Desktop 生产构建。
- [x] 在新的工作树临时输出目录构建 Windows x64 unpacked app 和 Portable；运行 node scripts/verify-release.mjs <输出目录> --local-test --write、node scripts/smoke-packaged.mjs <unpacked exe> 与 node scripts/smoke-portable.mjs <Portable exe>。只用本机 loopback smoke，不访问真实 Provider。
- [x] 仅复制 Portable、local-test manifest、隔离启动器和 README 到新 Desktop 目录，不覆盖任何文件；核对构建件与桌面副本 SHA-256 一致。
- [x] 再次核对旧 Desktop 1.1.15 与既有测试目录哈希未变，核对 PR #31 仍 OPEN 且未合并；记录 Owner 实际上游验证为 NOT_RUN。
- [ ] 所有本地验收通过后，仅按既有授权更新并推送 PR #31；不合并、不发 GitHub/正式版。

失败回退：停止交付未通过验证的版本；保留新目录和已有文件，不删除数据或产物。仅在 Owner 另行要求时撤回本 revision 源码变更。
