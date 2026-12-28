/* global QB */
'use strict';

(function () {
  const count = QB.systemView.fmtCount;
  const money = value => new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', maximumFractionDigits: 4, minimumFractionDigits: 2,
  }).format(value);
  let container;
  let running = false;
  let result;
  let status = '';

  function coverageIssues(source) {
    return source.unreadableRoots + source.unreadable + source.changed + source.invalidJson
      + source.unfinishedLine + source.invalidUsage + source.unsupportedUsage + source.ignoredLinks
      + source.unpairedRecord + source.uncertainForks;
  }

  function tableRow(label, left, right) {
    return `<tr><th scope="row">${label}</th><td>${left}</td><td>${right}</td></tr>`;
  }

  function reportHtml(report) {
    const { totals, coverage } = report;
    const span = provider => {
      const range = report.spans[provider];
      return range ? QB.esc(range.firstDay + ' – ' + range.lastDay) : '—';
    };
    const metric = (label, key) => tableRow(label, count(totals.claude[key]), count(totals.codex[key]));
    const source = (label, key) => tableRow(label, count(coverage.claude[key]), count(coverage.codex[key]));
    const partial = report.changedSinceStart || report.invalidRows || report.repeatedIds || report.sourceOverlaps
      || coverageIssues(coverage.claude) || coverageIssues(coverage.codex)
      || totals.claude.unavailable || totals.codex.unavailable;
    const skipped = report.invalidRows + report.repeatedIds;
    const days = [...new Set([...coverage.claude.incompleteDays, ...coverage.codex.incompleteDays])].sort();
    const uncertain = coverage.codex.uncertainForks + coverage.claude.uncertainForks;
    const months = report.months.slice().reverse().map(row => `<tr>
      <th scope="row">${QB.esc(row.period)} · ${row.provider === 'claude' ? 'Claude' : 'Codex'}</th>
      <td>${count(row.withinHistory)}</td><td>${count(row.possibleDuplicates)}</td>
      <td>${count(row.unavailable)}</td><td>${count(row.differentUsage)}</td><td>${count(row.differentPrices)}</td></tr>`).join('');
    return `<div class="qb-notice${partial ? ' warn' : ''}">
        ${partial ? 'Partial coverage.' : 'Review complete.'} History was left unchanged.
        ${report.changedSinceStart ? 'History changed during the scan. Run again when idle.' : ''}
        ${skipped ? count(skipped) + ' invalid or repeated stored rows.' : ''}
        ${report.sourceOverlaps ? count(report.sourceOverlaps) + ' overlapping source IDs counted once.' : ''}
        ${uncertain ? count(uncertain) + ' uncertain forks retained.' : ''}
        Values reflect available logs at ${QB.esc(new Date(report.asOf).toLocaleString('en-US'))}.
      </div>
      <table class="sys-review-table"><thead><tr><th scope="col">Usage records</th><th scope="col">Claude</th><th scope="col">Codex</th></tr></thead>
        <tbody>
          ${metric('Stored requests', 'stored')}
          ${metric('Reconstructed from logs', 'reconstructed')}
          ${metric('Matching usage', 'matched')}
          ${metric('Log only · within stored period', 'withinHistory')}
          ${metric('Newer than stored history', 'beyondHistory')}
          ${metric('Older than stored history', 'beforeHistory')}
          ${metric('No stored period yet', 'noHistory')}
          ${metric('Possible stored copies', 'possibleDuplicates')}
          ${metric('No matching source', 'unavailable')}
          ${metric('Different token counts', 'differentUsage')}
          ${metric('Different API estimates', 'differentPrices')}
        </tbody></table>
      <p class="muted">Periods run from each provider’s first stored request to its last. Logs may have expired or moved.
        A missing source alone does not prove a duplicate.</p>
      <details><summary>Sources and price checks</summary>
        <table class="sys-review-table"><thead><tr><th scope="col">Coverage</th><th scope="col">Claude</th><th scope="col">Codex</th></tr></thead><tbody>
          ${source('Files read', 'completeFiles')}
          ${tableRow('Stored period · UTC', span('claude'), span('codex'))}
          ${source('Files superseded by another source', 'shadowed')}
          ${source('Unreadable folders', 'unreadableRoots')}
          ${source('Unreadable files', 'unreadable')}
          ${source('Files changed during review', 'changed')}
          ${source('Skipped links', 'ignoredLinks')}
          ${source('Malformed lines', 'invalidJson')}
          ${source('Unfinished last lines', 'unfinishedLine')}
          ${source('Invalid usage records', 'invalidUsage')}
          ${source('Unsupported records', 'unsupportedUsage')}
          ${source('Inherited records', 'inherited')}
          ${source('Uncertain forks', 'uncertainForks')}
          ${source('Records retained in uncertain forks', 'uncertainEvents')}
          ${source('Parent sessions unavailable', 'missingParents')}
          ${metric('Ambiguous stored IDs', 'ambiguous')}
          ${metric('No source · other activity in session', 'unavailableInSeenSession')}
          ${metric('No source · session unseen', 'unavailableWithoutSession')}
          ${metric('Same time and usage under another ID', 'sameUsageOtherId')}
          ${metric('Multiple possible identity matches', 'ambiguousOtherId')}
          ${metric('Possible copies · repeated counters', 'repeatedSnapshots')}
          ${metric('Possible copies · linked sessions', 'linkedCopies')}
          ${metric('Possible copies · marked interval', 'markedIntervals')}
          ${tableRow('Compressed files decoded', '—', count(coverage.codex.decoded) + ' / ' + count(coverage.codex.compressed))}
          ${tableRow('Standalone results', '—', count(coverage.codex.headless))}
          ${tableRow('Log only · compressed, within stored period', '—', count(totals.codex.withinCompressed))}
          ${tableRow('Unpaired usage records', '—', count(coverage.codex.unpairedRecord))}
          ${tableRow('Unknown cache lifetime', count(totals.claude.unknownCacheSplit), '—')}
          ${metric('Stored without price', 'storedUnpriced')}
          ${metric('Price supplied by log', 'recordedPrices')}
          ${metric('Reconstructed without price', 'unpriced')}
          ${tableRow('Historical tier unknown', '—', count(totals.codex.tierUnknown))}
          ${tableRow('Current setting differs from stored tier', '—', count(totals.codex.currentTierDiffers))}
          ${tableRow('Recorded tier differs from stored tier', '—', count(totals.codex.explicitTierDiffers))}
          ${tableRow('One-hour cache writes · requests', count(totals.claude.knownHourWrites), '—')}
          ${tableRow('Prompts above 272,000 tokens', '—', count(totals.codex.longInputs))}
          ${metric('Matching requests with verified rates or recorded costs', 'comparablePrices')}
          ${metric('Historical rate unavailable', 'noHistoricalRate')}
          ${tableRow('Change in API estimate · comparable requests only', money(totals.claude.priceDeltaUSD), money(totals.codex.priceDeltaUSD))}
          ${metric('Legacy or synthetic rows excluded', 'legacy')}
        </tbody></table>
        <p class="muted">API estimates use recorded costs or saved rates. Subscription charges are separate.
          Current settings cannot establish a past service tier. Equal usage under another ID is a clue only.
          These cases remain in both the log-only and no-source counts.</p>
        ${days.length ? `<p class="muted">Check source files dated ${QB.esc(days.join(', '))}.</p>` : ''}
      </details>
      ${months ? `<details><summary>Monthly details · UTC</summary>
        <div class="sys-review-months"><table class="sys-review-table">
          <thead><tr><th scope="col">Month</th><th scope="col">Log only in period</th><th scope="col">Possible copies</th>
          <th scope="col">No source</th><th scope="col">Usage differs</th><th scope="col">Price differs</th></tr></thead><tbody>${months}</tbody>
        </table></div></details>` : ''}`;
  }

  function render() {
    if (!container) return;
    const restoreFocus = document.activeElement?.id === 'sys-review-usage';
    container.innerHTML = `<div class="qb-row">
        <div><h2>History review</h2>
          <p class="muted">Compare stored usage with local logs. Read-only and offline. Large archives can take several minutes.</p>
        </div>
        <button class="qb-btn" id="sys-review-usage" aria-controls="sys-review-result">${running ? 'Cancel review' : 'Review history'}</button>
      </div>
      <div id="sys-review-progress" role="status" aria-live="polite">${QB.esc(status)}</div>
      <div id="sys-review-result" aria-busy="${running}">${result ? reportHtml(result) : ''}</div>`;
    const button = container.querySelector('#sys-review-usage');
    button.addEventListener('click', startOrCancel);
    if (restoreFocus) button.focus({ preventScroll: true });
  }

  async function startOrCancel() {
    if (running) {
      await QB.ipc.invoke('system:cancel-usage-review').catch(() => {});
      return;
    }
    running = true;
    result = null;
    status = 'Checking stored history…';
    render();
    const unsubscribe = QB.ipc.on('system:review-progress', ({ completed, total }) => {
      status = `Reviewed ${count(completed)} of ${count(total)} files…`;
      const target = container.querySelector('#sys-review-progress');
      if (target) target.textContent = status;
    });
    try {
      const response = await QB.ipc.invoke('system:review-usage');
      if (response?.ok) {
        result = response.report;
        status = '';
      } else if (response?.error === 'cancelled') status = 'Review cancelled. History was left unchanged.';
      else if (response?.error === 'busy') status = 'A review is already running.';
      else status = 'History is unavailable. Retry after the current write finishes.';
    } catch {
      status = 'Could not review history. Try again when QuotaBar is idle.';
    } finally {
      unsubscribe();
      running = false;
      render();
    }
  }

  QB.mountUsageReview = target => {
    container = target;
    render();
  };
})();
