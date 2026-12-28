/* global QB */
'use strict';

(function () {
  const sources = {
    recorded: 'Recorded', calculated: 'Calculated', historical: 'Historical rates', fallback: 'Fallback estimate',
    estimated: 'Estimated', unknown: 'Source unknown', missing: 'Missing price', incomplete: 'Incomplete price',
    'no-tokens': 'No billable tokens',
  };
  const names = { reported: 'reported', context: 'from context', assumed: 'assumed', default: 'default',
    config: 'configuration', profile: 'profile', unknown: 'origin unknown' };
  const num = n => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const usd = n => n == null ? '—' : (n < 0 ? '−' : '') + '$' + Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2, maximumFractionDigits: Math.abs(n) < 0.01 ? 8 : 5,
  });
  const delta = n => n == null ? '—' : (n > 0 ? '+' : '') + usd(n);
  const duration = ms => ms == null ? '—' : ms < 1000 ? num(ms) + ' ms'
    : ms < 60000 ? num(ms / 1000) + ' s' : num(ms / 60000) + ' min';

  function metric(label, value, hint) {
    const tip = hint ? ` tabindex="0" data-tip="${QB.esc(hint)}"` : '';
    return `<div class="hr-measure"${tip}><span class="muted">${label}</span><strong>${value}</strong></div>`;
  }

  function priceRow(row) {
    const source = sources[row.source] || 'Unknown';
    const model = QB.esc(row.model);
    const rateModel = row.calculatedModel === null ? 'No confirmed pricing model' : QB.esc(row.calculatedModel);
    const rate = value => value == null ? '—' : usd(value);
    const note = row.comparison === 'verified' ? 'Saved rates verified by checksum'
      : row.comparison === 'bundled' ? 'Bundled rates' : 'Saved rates unavailable';
    const tier = QB.esc(row.tier) + (row.tierOrigin === 'unknown' ? '' : ' (' + names[row.tierOrigin] + ')');
    return `<details class="hr-price-detail">
      <summary class="hr-rate-grid">
        <span><b>${model}</b><small>${row.provider === 'claude' ? 'Claude' : 'Codex'} · ${source} · ${num(row.events)} ${row.events === 1 ? 'entry' : 'entries'}</small></span>
        <span>${row.source === 'missing' ? '—' : usd(row.knownUSD)}</span>
        <span>${usd(row.comparisonUSD)}</span>
        <span>${delta(row.differenceUSD)}</span>
      </summary>
      <div class="hr-rate-body">
        <div>Model ${model} (${names[row.modelOrigin]}) · Pricing model ${rateModel}</div>
        <div>Saved tier ${tier} · ${note} · Comparison tier ${QB.esc(row.comparisonTier)}</div>
        <div class="hr-measures hr-rate-values">
          ${metric('Input', rate(row.rates.input))}${metric('Output', rate(row.rates.output))}
          ${metric('Cache read', rate(row.rates.read))}${metric('Cache write', rate(row.rates.write))}
        </div>
        <p>Effective comparison rates per million tokens, weighted over ${num(row.compared)} of ${num(row.events)} entries. A dash means no applicable rate.</p>
        <p>Cache writes in tokens · 5 min ${num(row.cache5m)} · 1 hour ${num(row.cache1h)} · Unknown lifetime ${num(row.cacheUnknown)}</p>
        <p>${num(row.inputTokens)} uncached input · ${num(row.cacheReadTokens)} cache read · ${num(row.outputTokens)} output · ${num(row.uncoveredInputTokens)} input tokens without a stored price</p>
      </div>
    </details>`;
  }

  function prices(result) {
    if (!result.events) return '<p class="muted">No usage entries for this selection.</p>';
    const missing = result.missing || result.incomplete;
    return `<div class="hr-measures">
      ${metric('Known cost', result.missing === result.events ? '—' : usd(result.knownUSD))}
      ${metric('Comparison', usd(result.comparisonUSD), 'Only entries with a usable comparison rate are included.')}
      ${metric('Difference', delta(result.differenceUSD), 'Comparison minus saved cost for entries with both prices.')}
      ${metric('Comparable entries', num(result.comparable) + ' / ' + num(result.events))}
    </div>
    <p class="hr-coverage${missing ? ' has-gap' : ''}">${num(result.missing)} missing · ${num(result.incomplete)} incomplete · ${num(result.estimated)} estimated · ${num(result.compared)} with a comparison price</p>
    ${result.compared !== result.events || result.comparable !== result.events
      ? '<p class="muted">Totals can cover different entries. The difference uses only entries with both prices.</p>' : ''}
    <div class="hr-rate-grid hr-rate-head muted"><span>Model and price source</span><span>Saved</span><span>Compared</span><span>Difference</span></div>
    ${result.rows.map(priceRow).join('')}
    <p class="hr-day-note">Open a model to see rates, service tier and cache lifetime. Older entries may have no source information. Comparisons never change saved costs.</p>`;
  }

  function turns(result) {
    const t = result.tools;
    const count = (n, term) => num(n) + ' ' + term + (n === 1 ? '' : 's');
    const issues = [
      result.rejected && count(result.rejected, 'turn') + ' excluded',
      result.skippedFiles && count(result.skippedFiles, 'unreadable or changing file'),
      result.missingSessions && count(result.missingSessions, 'missing log'),
      result.ambiguousSessions && count(result.ambiguousSessions, 'mixed-project session') + ' skipped',
    ].filter(Boolean);
    const note = `<p class="hr-coverage${issues.length ? ' has-gap' : ''}">${[count(result.scanned, 'log') + ' checked', ...issues].join(' · ')}</p>`;
    if (!result.samples) return `<p>No verified completed Codex turns for this selection.</p>${note}
      <p class="muted">Some logs have usage counts but no matching completion or timing records.</p>`;
    return `<div class="hr-measures">
      ${metric('Completed turns', num(result.samples))}
      ${metric('Median duration', duration(result.medianDurationMs))}
      ${metric('Median first token', duration(result.medianFirstTokenMs), 'Time to the first model token. This can include internal reasoning before any visible answer.')}
      ${metric('Output tokens/s', num(result.tokensPerSecond), 'All output tokens divided by total turn duration, including wait time and tool calls.')}
    </div>
    <p class="hr-coverage">${count(result.outputTokens, 'output token')} over ${duration(result.elapsedMs)} · First token measured for ${num(result.firstTokenSamples)} of ${count(result.samples, 'turn')}${result.p95DurationMs == null ? '' : ' · P95 duration ' + duration(result.p95DurationMs)}</p>
    <h3>Tool activity</h3>
    <div class="hr-measures">
      ${metric('Tool calls', num(t.calls))}${metric('Tool time', duration(t.waitMs), 'Overlapping tool intervals count once per turn. The model may also have been working.')}
      ${metric('Slow calls', num(t.slow), 'Calls lasting at least 10 seconds.')}
      ${metric('Tool errors', num(t.errors))}
    </div>
    <p class="hr-coverage">${num(t.succeeded)} successful · ${count(t.nonzeroExits, 'nonzero exit')} · ${num(t.declined)} declined · ${count(t.unknown, 'unknown outcome')}</p>
    <p class="muted">${num(t.measured)} of ${count(t.calls, 'call')} timed. Combined duration ${duration(t.durationMs)}. Overlapping calls count once in tool time.</p>
    ${note}
    <p class="hr-day-note">First tokens can be internal reasoning. Throughput includes tool calls and waits. A dash means no measurement.</p>`;
  }

  let serial = 0;
  let active;
  function cancel() {
    serial++;
    if (!active) return;
    const host = active.closest('#hr-insights');
    if (host) delete host.dataset.loaded;
    active.hidden = true;
    active = undefined;
    void QB.ipc.invoke('reports:cancel-insights').catch(() => {});
  }

  function show(host, filter, agg) {
    if (host.dataset.loaded) return;
    host.dataset.loaded = 'true';
    host.innerHTML = `<div class="qb-stack">
      <section class="qb-panel">
        <div class="qb-row hr-insight-head"><h2>Price details</h2>
          <select id="hr-scenario" class="qb-field" aria-label="Comparison rates">
            <option value="original">Saved rates</option>
            <option value="bundled">Bundled rates</option>
            <option value="standard">Bundled · Standard tier</option>
          </select>
        </div>
        <div id="hr-prices" aria-live="polite"></div>
      </section>
      <section class="qb-panel" id="hr-timing">
        <div class="qb-row hr-insight-head"><h2>Completed Codex turns</h2>
          <button type="button" class="qb-btn" id="hr-run-turns"${filter.provider === 'claude' ? ' disabled' : ''}>Analyze turns</button>
          <button type="button" class="qb-btn" id="hr-cancel-turns" hidden>Cancel</button>
        </div>
        <p class="muted">${filter.provider === 'claude' ? 'Select Codex or All providers to analyze completed turns.' :
          'Reads local Codex logs on demand. Only aggregate timings and tool outcomes are shown. Turns use completion day. Costs stay on request day.'}</p>
        <div id="hr-turns" aria-live="polite"></div>
      </section>
      ${agg === 'hourly' ? '<p class="muted">Insights cover the entire date range. Hourly charts and exports show up to 168 hours.</p>' : ''}
    </div>`;
    const scenario = host.querySelector('#hr-scenario');
    const start = host.querySelector('#hr-run-turns');
    const stop = host.querySelector('#hr-cancel-turns');
    const priceOutput = host.querySelector('#hr-prices');
    const turnOutput = host.querySelector('#hr-turns');

    async function request(timing) {
      cancel();
      const seq = serial;
      const out = timing ? turnOutput : priceOutput;
      active = stop;
      stop.hidden = !timing;
      start.hidden = timing;
      start.disabled = !timing || filter.provider === 'claude';
      scenario.disabled = timing;
      out.textContent = timing ? 'Reading local completion records…' : 'Checking saved costs…';
      const unsubscribe = timing ? QB.ipc.on('reports:insight-progress', progress => {
        if (serial !== seq || !host.isConnected || !progress.total) return;
        out.textContent = `Checking local logs… ${num(progress.processed)} / ${num(progress.total)} · ${num(progress.samples)} verified so far`;
      }) : undefined;
      try {
        const query = timing ? { kind: 'turns' } : { kind: 'prices', scenario: scenario.value };
        const data = await QB.ipc.invoke('reports:insights', { ...filter, ...query });
        if (serial !== seq || !host.isConnected) return;
        if (data.status || QB.isPortableDataPreparing(data)) throw new Error('Analysis unavailable');
        out.innerHTML = timing ? turns(data) : prices(data);
        QB.portalTip?.bindDataTips(out, '.hr-measure[data-tip]');
      } catch {
        if (serial === seq && host.isConnected) out.textContent = 'Could not complete the analysis. Retry after the next refresh.';
      } finally {
        unsubscribe?.();
        if (serial === seq) {
          active = undefined;
          stop.hidden = true;
          start.hidden = false;
          start.disabled = filter.provider === 'claude';
          scenario.disabled = false;
        }
      }
    }
    start.onclick = () => void request(true);
    stop.onclick = () => {
      cancel();
      scenario.disabled = false;
      start.hidden = false;
      start.disabled = false;
      turnOutput.textContent = 'Analysis cancelled.';
      start.focus();
    };
    scenario.onchange = () => void request(false);
    void request(false);
  }

  QB.historyInsights = { show, cancel };
})();
