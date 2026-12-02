function upstreamTestFailure(status, body) {
  if (body?.error === "destination_changed") {
    return new Error("上游内网 DNS 地址已变化，或公网与内网目标发生切换。请确认目标可信后，编辑并重新保存 Base URL。");
  }
  if (body?.error === "destination_untrusted") return new Error("上游地址解析失败或包含未经允许的网络地址（HTTP 502）。请检查域名解析和内网信任设置。");
  if (body?.error === "system_proxy_resolution_failed" || body?.error === "invalid_proxy_configuration") return new Error("无法确定系统代理路径。请检查 Windows 系统代理或 PAC。");
  if (body?.error === "proxy_connection_failed") return new Error("通过系统代理连接上游失败。请检查代理是否可用。");
  if (body?.error === "proxy_auth_required") return new Error("系统代理要求身份验证。请先检查系统代理登录状态。");
  if (body?.error === "redirect_rejected") return new Error("上游返回了重定向。请检查 Base URL 是否指向最终接口。");
  if (body?.error === "timeout") return new Error("上游连通测试超时（HTTP 502）。");
  if (body?.error === "upstream_http_error" && Number.isInteger(body.upstreamStatus)) return new Error(`上游模型列表接口返回 HTTP ${body.upstreamStatus}。请检查上游服务状态；如为 401/403，请核对凭证。`);
  if (body?.error === "dns") return new Error("上游域名无法解析。请检查系统 DNS 或当前网络/VPN。");
  if (body?.error === "connection") return new Error("无法连接上游服务器。请检查当前网络、VPN/TUN 和上游地址。");
  if (body?.error === "tls") return new Error("上游 TLS 安全连接失败。请检查证书、系统时间和上游域名。");
  if (body?.error === "invalid_response") return new Error("上游返回的数据格式无效，或响应超过安全大小限制。");
  if (body?.error === "result_not_saved") return new Error("上游连接成功，但模型结果未能保存到本机；请检查文件占用、磁盘空间或权限后重试。");
  if (body?.error === "unavailable") return new Error(`上游模型列表接口暂不可用（本机服务 HTTP ${status}）。请检查服务地址和凭证。`);
  return new Error(`上游连通测试失败（本机服务 HTTP ${status}）。`);
}

function registerUpstreamTestIpc({ ipcMain, isTrustedSender, getControlPort, getControlToken, fetchImpl = fetch } = {}) {
  if (!ipcMain || typeof isTrustedSender !== "function" || typeof getControlPort !== "function" || typeof getControlToken !== "function" || typeof fetchImpl !== "function") {
    throw new Error("Upstream test IPC configuration is invalid");
  }

  ipcMain.handle("runtime:test-upstream", async (event, upstreamId) => {
    if (!isTrustedSender(event) || typeof upstreamId !== "string" || !upstreamId.trim() || upstreamId.length > 100) {
      throw new Error("Untrusted runtime request");
    }
    const response = await fetchImpl(`http://127.0.0.1:${getControlPort()}/v1/control/upstreams/${encodeURIComponent(upstreamId)}/test`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${getControlToken() || ""}` },
      body: "{}",
    });
    if (!response.ok) {
      let body = {};
      try { body = await response.json(); } catch {}
      throw upstreamTestFailure(response.status, body);
    }
    return response.json();
  });
}

module.exports = { registerUpstreamTestIpc };
