/** An open page belongs to one build. Installing another build removes this
 * page's own files, so parts that load later, such as chart workers, stop
 * working until the page is reloaded. A missing own script proves that; an
 * unreachable server or any other reply does not. */
export function createPageVersionWatch({ document, fetchImpl = fetch, clock = () => performance.now(), intervalMs = 5 * 60_000 }) {
  const notice = document.getElementById('page-version-notice');
  const script = document.querySelector('script[type="module"][src]')?.src;
  let checkedAt = clock(), checking = false, outdated = false;
  document.getElementById('page-version-reload').addEventListener('click', () => document.defaultView.location.reload());
  return { async check({ force = false } = {}) {
    if (!script || checking || outdated || document.hidden || !force && clock() - checkedAt < intervalMs) return;
    checking = true; checkedAt = clock();
    try {
      const { status } = await fetchImpl(script, { method: 'HEAD', cache: 'no-store' });
      if (status === 404) { outdated = true; notice.hidden = false; }
    } catch { /* The connection notice covers an unreachable server. */ }
    finally { checking = false; }
  } };
}
