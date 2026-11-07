import type { ProviderErrorCode } from '../providers/deepseek';

export interface ConnectionFailure {
  code: ProviderErrorCode;
  /** HTTP status only. Never derived from, or combined with, upstream response bodies. */
  status?: number;
}

/**
 * Static, credential-free diagnostics for the connection test. The provider never
 * reads error bodies, so callers get the HTTP status and nothing else; hints are
 * fixed strings chosen from that status and the provider error code.
 */
export function connectionHint(failure: ConnectionFailure): string {
  const status = failure.status;
  switch (failure.code) {
    case 'authentication':
      return '密钥无效或已失效（HTTP 401）。请重新输入有效密钥并保存。';
    case 'network':
      if (status === 400) return '模型服务拒绝请求（HTTP 400）。请检查「模型名称」是否为该服务支持的 API ID，以及「API 地址」是否与之匹配。';
      if (status === 402) return '账户余额不足或额度用尽（HTTP 402）。请到服务商控制台充值后重试。';
      if (status === 404) return '接口不存在（HTTP 404）。请检查 API 地址，通常只填服务根地址，不要带接口路径。';
      if (status === 429) return '触发限流（HTTP 429），请稍后重试。';
      if (status !== undefined && status >= 500 && status < 600) return `模型服务暂时不可用（HTTP ${status}），请稍后重试。`;
      return '无法连接模型服务。请检查网络、代理、防火墙及 API 地址是否可达。';
    case 'timeout':
      return '模型服务响应超时（15 秒）。请检查网络后重试。';
    case 'invalid_response':
      return '模型服务返回了不兼容的流式响应。请确认服务支持 OpenAI 兼容的 chat/completions SSE 格式。';
    case 'cancelled':
      return '连接测试已取消。';
    case 'output_limit':
      return '模型输出超过安全限制，连接测试已停止。';
    default:
      return '连接测试失败，请检查设置后重试。';
  }
}
