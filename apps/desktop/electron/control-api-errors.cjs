const requestLogClearMessages = Object.freeze({
  storage_busy: "清空失败：本机数据文件正被其他操作占用，请稍后重试。",
  storage_unwritable: "清空失败：本机数据文件无法写入。请确认磁盘可写，并关闭可能锁定文件的程序后重试。",
  storage_full: "清空失败：磁盘空间不足。",
});

function requestLogClearFailure(status, code) {
  const message = Object.hasOwn(requestLogClearMessages, code) ? requestLogClearMessages[code] : "清空请求日志失败：本机服务未能保存变更。";
  return new Error(`${message}（本机服务 HTTP ${status}）`);
}

module.exports = { requestLogClearFailure };
