export function auditStatus(status: string, approval = false): string {
  if (status === 'unknown') return '上次中断，结果不明，请检查文件'
  if (approval && status === 'failed') return 'failed（可能已部分写入，请检查实际文件）'
  if (approval && status === 'cancelled') return 'cancelled（请检查实际文件及其他审批结果）'
  return status
}
