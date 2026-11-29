import { finiteMetric, sanitizeTokens } from '../domain/request-log';
import { workspaceFixtures } from "./fixtures";
import type { CallLog, RouteTestResult, StreamFailurePhase, UpstreamUpdateInput, UsageDiagnostic, UsageDiagnosticField, UsageDiagnosticSource, UsageDiagnosticStatus, WorkspaceFixtures } from "../domain/types";

function httpStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function streamFailurePhase(value: unknown): StreamFailurePhase | undefined {
  return value === "upstream_headers" || value === "upstream_body" || value === "downstream_closed" ? value : undefined;
}

const usageDiagnosticStatuses = new Set<UsageDiagnosticStatus>(["reported", "partial", "missing", "invalid"]);
const usageDiagnosticSources = new Set<UsageDiagnosticSource>(["usage", "message.usage", "response.usage"]);
const usageDiagnosticFields = new Set<UsageDiagnosticField>(["usage", "input_tokens", "output_tokens", "prompt_tokens", "completion_tokens", "total_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "input_tokens_details", "output_tokens_details", "prompt_tokens_details", "completion_tokens_details", "cache_creation", "input_tokens_details.cached_tokens", "output_tokens_details.reasoning_tokens", "prompt_tokens_details.cached_tokens", "completion_tokens_details.reasoning_tokens", "input_tokens_details.audio_tokens", "output_tokens_details.audio_tokens", "prompt_tokens_details.audio_tokens", "completion_tokens_details.audio_tokens", "cache_creation.ephemeral_5m_input_tokens", "cache_creation.ephemeral_1h_input_tokens"]);

function usageDiagnostic(value: unknown): UsageDiagnostic | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (!usageDiagnosticStatuses.has(input.status as UsageDiagnosticStatus)) return undefined;
  const filter = <T extends string>(items: unknown, allowed: Set<T>): T[] => Array.isArray(items) ? [...new Set(items.filter((item): item is T => typeof item === "string" && allowed.has(item as T)))] : [];
  const sources = filter(input.sources, usageDiagnosticSources);
  const missingFields = filter(input.missingFields, new Set(["input_tokens", "output_tokens", "prompt_tokens", "completion_tokens"]));
  const invalidFields = filter(input.invalidFields, usageDiagnosticFields);
  return { status: input.status as UsageDiagnosticStatus, sources, missingFields, invalidFields };
}

function requestLogStatuses(item: any): Pick<CallLog, "httpStatus" | "upstreamStatus" | "gatewayStatus" | "streamFailurePhase"> {
  const phase = streamFailurePhase(item.streamFailurePhase);
  return {
    httpStatus: httpStatus(item.httpStatus),
    upstreamStatus: httpStatus(item.upstreamStatus),
    gatewayStatus: httpStatus(item.gatewayStatus),
    ...(phase ? { streamFailurePhase: phase } : {}),
  };
}

function requestLogTimings(item: any): Partial<Pick<CallLog, "upstreamHeadersMs" | "upstreamFirstByteMs" | "upstreamBodyMs" | "upstreamChunkCount" | "gatewayProcessingMs">> {
  const upstreamHeadersMs = finiteMetric(item.upstreamHeadersMs);
  const upstreamFirstByteMs = finiteMetric(item.upstreamFirstByteMs);
  const upstreamBodyMs = finiteMetric(item.upstreamBodyMs);
  const upstreamChunkCount = Number.isSafeInteger(item.upstreamChunkCount) && item.upstreamChunkCount >= 0 ? item.upstreamChunkCount : undefined;
  const gatewayProcessingMs = finiteMetric(item.gatewayProcessingMs);
  return {
    ...(upstreamHeadersMs === undefined ? {} : { upstreamHeadersMs }),
    ...(upstreamFirstByteMs === undefined ? {} : { upstreamFirstByteMs }),
    ...(upstreamBodyMs === undefined ? {} : { upstreamBodyMs }),
    ...(upstreamChunkCount === undefined ? {} : { upstreamChunkCount }),
    ...(gatewayProcessingMs === undefined ? {} : { gatewayProcessingMs }),
  };
}

const gatewayErrors: Record<string, string> = { system_proxy_resolution_failed: "无法确定系统代理路径", invalid_proxy_configuration: "系统代理返回了无法使用的路径", proxy_connection_failed: "通过系统代理连接上游失败", proxy_auth_required: "系统代理要求身份验证", redirect_rejected: "上游返回了重定向，请检查 Base URL", all_upstreams_unavailable: "所有上游当前均不可用", upstream_error: "上游请求失败，请检查上游状态和日志", upstream_connection_reset: "上游连接被重置，请检查上游服务或网络", upstream_timeout: "上游响应超时", unsupported_feature: "当前请求包含不支持的协议特性", multiple_candidates_unsupported: "当前目标协议不支持一次生成多个候选结果", route_not_found: "路由未匹配到此请求协议", model_capability_unsupported: "模型配置明确不支持该请求能力", invalid_model_capabilities: "模型能力配置无效，请检查模型路由", invalid_max_output_tokens: "最大输出参数无效，请填写正整数", model_reasoning_range_conflict: "模型支持的推理强度与路由区间没有交集" };
function gatewayErrorDescription(item: any): string | undefined {
  if (typeof item.errorCode !== "string") return undefined;
  const description = item.errorCode === "unsupported_feature" && (item.errorField || item.errorDirection) ? "当前目标协议无法表达该字段" : gatewayErrors[item.errorCode] || item.errorCode;
  const detail = [typeof item.errorField === "string" ? `字段 ${item.errorField}` : undefined, typeof item.errorDirection === "string" ? `方向 ${item.errorDirection}` : undefined].filter(Boolean).join("，");
  return detail ? `${description}（${detail}）` : description;
}

export type WorkspaceClient = {
  getWorkspace(): Promise<WorkspaceFixtures>;
  simulateUpstreamTest(upstreamId: string): Promise<{ simulated: boolean; message: string }>;
  testRoute?(routeId: string, prompt: string): Promise<RouteTestResult>;
  createClientKey?(name: string, scope?: string[]): Promise<{ id: string; key: string }>;
  rotateClientKey?(id: string): Promise<{ key: string }>;
  revokeClientKey?(id: string): Promise<{ enabled: boolean }>;
  permanentlyDeleteClientKey?(id: string): Promise<{ id: string; deleted: true }>;
  clearRequestLogs?(): Promise<{ deleted: true; removedCount: number }>;
  createUpstream?(input: { name: string; baseUrl: string; apiKey?: string; allowPrivateNetwork?: boolean }): Promise<unknown>;
  updateUpstream?(id: string, input: UpstreamUpdateInput): Promise<unknown>;
  deleteUpstream?(id: string): Promise<{ id: string; deleted: true } | { deleted: false; error: string; routes: Array<{ id: string; alias: string; inboundProtocol: string }> }>;
  saveModelRoutes?(selection: import("../domain/types").ModelRouteSelection): Promise<unknown>;
  createRoute?(input: { alias: string; inboundProtocol: string; outboundProtocol: string; upstreamId: string; modelId: string }): Promise<unknown>;
  deleteRoute?(id: string): Promise<unknown>;
  updateRoute?(id: string, input: { alias?: string; inboundProtocol?: string; outboundProtocol?: string; upstreamId?: string; modelId?: string; enabled?: boolean }): Promise<unknown>;
  updateSettings?(input: { usageRetentionCount: number }): Promise<unknown>;
};

export const fixtureWorkspaceClient: WorkspaceClient = {
  async getWorkspace() {
    return structuredClone(workspaceFixtures);
  },
  async simulateUpstreamTest(upstreamId) {
    const upstream = workspaceFixtures.upstreams.find((item) => item.id === upstreamId);
    if (!upstream) throw new Error("找不到该上游服务");
    return { simulated: true, message: `${upstream.name}：连通测试未执行，当前仅为界面演示` };
  },
  async testRoute() {
    throw new Error("真实请求仅可在 Desktop 本机运行时发起。");
  },
};

function mapRuntimeUpstream(item: any): WorkspaceFixtures["upstreams"][number] {
  const validLastCheck = item.lastCheck &&
    (item.lastCheck.status === "success" || item.lastCheck.status === "failed") &&
    typeof item.lastCheck.attemptedAt === "string";
  const lastCheck = validLastCheck ? {
    status: item.lastCheck.status,
    attemptedAt: item.lastCheck.attemptedAt,
    ...(typeof item.lastCheck.errorCode === "string" && item.lastCheck.errorCode.length <= 64 ? { errorCode: item.lastCheck.errorCode } : {}),
    ...(Number.isInteger(item.lastCheck.upstreamStatus) && item.lastCheck.upstreamStatus >= 100 && item.lastCheck.upstreamStatus <= 599 ? { upstreamStatus: item.lastCheck.upstreamStatus } : {}),
  } : undefined;
  const lastCheckedAt = typeof item.lastCheckedAt === "string" && item.lastCheckedAt.length <= 64 ? item.lastCheckedAt : undefined;
  const status = lastCheck?.status === "failed" ? "连接失败"
    : lastCheckedAt ? "已连接"
      : item.enabled ? "待测试" : "未连接";
  return {
    id: item.id,
    name: item.name,
    baseUrl: item.baseUrl,
    credentialLabel: item.credentialRef ? "已配置（已脱敏）" : "未配置",
    status,
    models: Array.isArray(item.models) ? item.models : [],
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    ...(lastCheck ? { lastCheck } : {}),
  };
}

export function mapRuntimeState(state: any): WorkspaceFixtures {
  const protocol = (value: string) => value as WorkspaceFixtures["routes"][number]["inboundProtocol"];
  const upstreamNames = new Map((Array.isArray(state.upstreams) ? state.upstreams : []).map((item: any) => [item.id, item.name]));
  const retentionCount = state.settings?.usageRetentionCount;
  const usageRetentionCount = typeof retentionCount === "number" && Number.isSafeInteger(retentionCount) && retentionCount > 0 ? retentionCount : undefined;
  return {
    meta: { source: "runtime", live: true },
    ...(usageRetentionCount === undefined ? {} : { usageRetentionCount }),
    gateway: { state: state.runtimeStatus?.state === "failed" ? "启动失败" : "运行中", url: `http://${state.settings.gatewayHost}:${state.settings.gatewayPort}`, metrics: state.metrics },
    upstreams: state.upstreams.map(mapRuntimeUpstream),
    routes: state.routes.map((item: any) => ({ id: item.id, alias: item.alias, inboundProtocol: protocol(item.inboundProtocol), outboundProtocol: protocol(item.outboundProtocol), enabled: item.enabled, failover: item.failover, ...(item.reasoning ? { reasoning: { min: item.reasoning.min, max: item.reasoning.max } } : {}), ...(item.capabilities ? { capabilities: structuredClone(item.capabilities) } : {}), targets: (item.targets?.length ? item.targets : [{ upstreamId: item.upstreamId, modelId: item.modelId }]).map((target: any) => ({ upstreamId: target.upstreamId, upstreamModel: target.modelId })) })),
    logs: (state.usage || []).map((item: any) => ({ id: item.requestId, time: item.createdAt, model: item.modelId, credential: "已脱敏", upstream: item.upstreamName || upstreamNames.get(item.upstreamId) || "—", reasoning: typeof item.reasoningEffort === "string" ? item.reasoningEffort : undefined, ...requestLogStatuses(item), ...requestLogTimings(item), error: gatewayErrorDescription(item), direction: `${item.inboundProtocol ?? "—"} → ${item.outboundProtocol ?? "—"} → ${item.inboundProtocol ?? "—"}`, status: (item.status === "completed" ? "成功" : "失败") as WorkspaceFixtures["logs"][number]["status"], durationMs: finiteMetric(item.durationMs) ?? null, stream: typeof item.stream === "boolean" ? item.stream : undefined, firstTokenMs: finiteMetric(item.firstTokenMs), tokens: sanitizeTokens(item.tokens), usageDiagnostic: usageDiagnostic(item.usageDiagnostic) })),
    credentials: state.clientKeys.map((item: any) => ({ id: item.id, label: item.name, preview: "cxrg_••••••••", scope: item.scope?.length ? item.scope.join(", ") : "全部模型", createdAt: item.createdAt.slice(0, 10), lastUsed: item.enabled ? (item.lastUsedAt || "暂无记录") : "已撤销", status: item.enabled ? "运行时" as const : "已撤销" as const })),
    settings: [{ label: "Gateway 监听地址", value: state.settings.gatewayHost, available: true }, { label: "本机端口", value: String(state.settings.gatewayPort), available: true }, { label: "网络请求策略", value: "跟随本机网络（默认）", available: true }, { label: "日志保留条数", value: `${state.settings.usageRetentionCount ?? 1000} 条`, available: true }, { label: "开机启动", value: "关闭", available: false }],
  };
}

export const runtimeWorkspaceClient: WorkspaceClient = {
  async getWorkspace() {
    if (!window.desktopControls) throw new Error("Desktop runtime unavailable");
    return mapRuntimeState(await window.desktopControls.getWorkspace());
  },
  async simulateUpstreamTest(upstreamId) {
    if (!window.desktopControls) throw new Error("Desktop runtime unavailable");
    const result = await window.desktopControls.testUpstream(upstreamId) as { ok: boolean; models?: string[] };
    if (!result.ok) throw new Error("上游连通测试未成功，请检查上游设置。");
    return { simulated: false, message: `连通成功，发现 ${(result.models || []).length} 个模型` };
  },
  async testRoute(routeId, prompt) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.testRoute(routeId, prompt); },
  async createClientKey(name, scope) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.createClientKey(name, scope) as Promise<{ id: string; key: string }>; },
  async rotateClientKey(id) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.rotateClientKey(id) as Promise<{ key: string }>; },
  async revokeClientKey(id) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.revokeClientKey(id) as Promise<{ enabled: boolean }>; },
  async permanentlyDeleteClientKey(id) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.permanentlyDeleteClientKey(id); },
  async clearRequestLogs() { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.clearRequestLogs(); },
  async createUpstream(input) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.createUpstream(input); },
  async updateUpstream(id, input) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.updateUpstream(id, input); },
  async deleteUpstream(id) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.deleteUpstream(id); },
  async saveModelRoutes(selection) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.saveModelRoutes(selection); },
  async createRoute(input) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.createRoute(input); },
  async deleteRoute(id) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.deleteRoute(id); },
  async updateRoute(id, input) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.updateRoute(id, input); },
  async updateSettings(input) { if (!window.desktopControls) throw new Error("Desktop runtime unavailable"); return window.desktopControls.updateSettings(input); },
};

export const defaultWorkspaceClient: WorkspaceClient = typeof window !== "undefined" && window.desktopControls?.getWorkspace ? runtimeWorkspaceClient : fixtureWorkspaceClient;
