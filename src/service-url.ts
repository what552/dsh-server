export function httpBase(address: string, allowPrefix = false) {
  const url = new URL(address);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password ||
      url.search || url.hash || (!allowPrefix && url.pathname !== '/')) throw new Error('地址需要 HTTPS 或本机回环 HTTP');
  return url.href.replace(/\/$/, '');
}
