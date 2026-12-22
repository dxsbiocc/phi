import { defineCopy } from './i18n'

export const userFacingErrorCopy = defineCopy(
  {
    genericFallback: 'Operation failed. Please try again.',
    connectionRefused:
      'Could not connect to the target service. Check that it is running and verify the address and port.',
    hostNotFound:
      'Could not resolve the server address. Check your network, DNS, or proxy settings.',
    timedOut: 'The request timed out. Check your network connection and try again.',
    networkInterrupted:
      'The network connection was interrupted. Check your network or proxy settings and try again.',
    permissionDenied: 'Permission denied. Check file or folder permissions and try again.',
    notFound: 'The requested file or directory could not be found. Check that the path exists.',
    diskFull: 'Not enough disk space available. Free up space and try again.',
    invalidResponseFormat: 'Received an unexpected response format. Please try again.',
    localDatabaseLocked: 'Local data storage is busy. Wait a moment and try again.',
    localDatabaseError: 'Local data cache encountered an error. Restart the app and try again.'
  },
  {
    genericFallback: '操作失败，请稍后重试。',
    connectionRefused: '无法连接到目标服务，请确认服务已启动且地址与端口正确。',
    hostNotFound: '无法解析服务器地址，请检查网络连接、DNS 或代理设置。',
    timedOut: '请求超时，请检查网络连接后重试。',
    networkInterrupted: '网络连接中断，请检查网络或代理设置后重试。',
    permissionDenied: '没有足够的访问权限，请检查文件或目录权限后重试。',
    notFound: '找不到目标文件或目录，请确认路径是否存在。',
    diskFull: '磁盘空间不足，请清理空间后重试。',
    invalidResponseFormat: '返回数据格式异常，无法解析，请稍后重试。',
    localDatabaseLocked: '本地数据存储正忙，请稍后重试。',
    localDatabaseError: '本地数据缓存异常，请重启应用后重试。'
  }
)
