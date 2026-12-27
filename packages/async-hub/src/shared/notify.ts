/** 派发前已移交所有权，单个消费者或释放器的异常只结束这次调用。 */
export function notify<T>(callback: (value: T) => void, value: T): void {
  try {
    callback(value);
  } catch {
    // 后续消费者仍须收到本帧结果。
  }
}

export function errorText(cause: unknown): string {
  let message = "host task failed";
  try {
    message = `${cause}`;
  } catch {
    // 宿主也能抛出无法转为字符串的值。
  }
  return message;
}
