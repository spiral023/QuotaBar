/* global QB */
'use strict';

window.QB = window.QB || {};
QB.charts = QB.charts || {};
QB.charts.mutedTextColor = '#a4aebe';

// Keep nearby plan labels on separate lines, including at the right edge.
QB.charts.planChangePlugin = {
  id: 'planChanges',
  afterDatasetsDraw(chart, _args, opts) {
    const changes = opts && opts.changes;
    if (!Array.isArray(changes) || !changes.length) return;
    const { ctx, chartArea: { top, bottom, left, right }, scales: { x } } = chart;
    ctx.save();
    ctx.font = "9px 'DM Sans', system-ui, sans-serif";
    ctx.textBaseline = 'top';
    const rows = [];
    for (const ch of changes) {
      if (ch._index == null) continue;
      const px = x.getPixelForValue(ch._index);
      if (px == null || isNaN(px)) continue;
      ctx.strokeStyle = 'rgba(180,200,216,0.45)';
      ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, bottom); ctx.stroke();
      ctx.setLineDash([]);
      const width = Math.min(ctx.measureText(ch.label).width, right - left);
      const start = px + 3 + width <= right ? px + 3 : Math.max(left, px - 3 - width);
      let row = 0;
      while (rows[row]?.some(([a, b]) => start < b + 4 && start + width + 4 > a)) row++;
      (rows[row] ??= []).push([start, start + width]);
      const y = top + row * 12;
      ctx.fillStyle = 'rgba(15,19,25,0.85)';
      ctx.fillRect(start - 2, y, width + 4, 12);
      ctx.fillStyle = '#b4c8d8';
      ctx.fillText(ch.label, start, y + 2, right - left);
    }
    ctx.restore();
  },
};

// History uses ISO weeks and months, while Analytics uses period start dates.
// Only mark a period present on the axis. Gaps must never shift an event.
QB.charts.mapChangesToIndex = function(changes, keys, resolution, provider = 'all') {
  if (!Array.isArray(changes) || !changes.length) return [];
  function period(key) {
    if (resolution === 'monthly') return key.slice(0, 7);
    if (resolution === 'weekly' && !key.includes('-W')) return QB.modelsCalc.isoWeek(key);
    return key;
  }
  const positions = new Map(keys.map((key, index) => [period(key), index]));
  const markers = [];
  for (const change of changes) {
    if (provider !== 'all' && change.provider !== provider) continue;
    const key = resolution === 'hourly' ? change.hour : period(change.day);
    const index = positions.get(key);
    if (index !== undefined) markers.push({ label: change.label, _index: index });
  }
  return markers;
};

// Match the precision of the tick interval, including narrow price ranges.
QB.charts.costTick = function(value, _index, ticks = []) {
  const steps = ticks.slice(1).map((tick, i) => Math.abs(tick.value - ticks[i].value)).filter(step => step > 0);
  const step = steps.length ? Math.min(...steps) : (Math.abs(value) < 1 ? 0.01 : 1);
  let digits = 0;
  while (digits < 10 && Math.abs(step - Number(step.toFixed(digits))) > 1e-8 * step) digits++;
  return '$' + Number(value).toFixed(digits);
};

QB.charts.createLine = function(ctx, labels, datasets, opts) {
  const stacked = !!opts?.stackedBars;
  const isTokens = opts?.yFormat === 'tokens';
  const isRoi     = opts?.yFormat === 'roi';
  const isRate    = opts?.yFormat === 'rate';
  const isMinutes = opts?.yFormat === 'minutes';
  const yFmt   = isTokens ? v => QB.fmtTokens(v)
               : isRoi  ? (v) => Number(v).toFixed(1) + '×'
               : isRate ? (v) => '$' + Number(v).toFixed(2)
               : isMinutes ? (v) => Number(v).toFixed(0) + ' min'
               : QB.charts.costTick;
  const tipFmt = isTokens
    ? item => ` ${item.dataset.label}: ${QB.fmtTokens(item.parsed.y)}`
    : isRoi
    ? (item) => ` ${item.dataset.label}: ${item.parsed.y.toFixed(1)}×`
    : isRate
    ? (item) => ` ${item.dataset.label}: $${item.parsed.y.toFixed(2)} /MTok`
    : isMinutes
    ? (item) => ` ${item.dataset.label}: ${item.parsed.y.toFixed(0)} min`
    : (item) => ` ${item.dataset.label}: $${item.parsed.y.toFixed(2)}`;
  return new Chart(ctx, {
    type: stacked ? 'bar' : 'line',
    data: { labels, datasets },
    plugins: [QB.charts.planChangePlugin],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 240 },
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#252b36',
          borderColor: 'rgba(255,255,255,0.1)',
          borderWidth: 1,
          titleColor: '#c5cfdf',
          bodyColor: '#b4bdcb',
          padding: 8,
          callbacks: {
            label: tipFmt,
          },
        },
        planChanges: { changes: (opts && opts.planChanges) || [] },
      },
      scales: {
        x: {
          stacked,
          grid: { display: false },
          border: { color: 'rgba(255,255,255,0.07)' },
          ticks: {
            color: QB.charts.mutedTextColor,
            font: { family: "'DM Sans', sans-serif", size: 11 },
            maxTicksLimit: 8,
            maxRotation: 0,
          },
        },
        y: {
          stacked,
          grid: { color: '#303541bf' },
          border: { color: 'rgba(255,255,255,0.07)' },
          ticks: {
            color: QB.charts.mutedTextColor,
            font: { family: "'DM Sans', sans-serif", size: 11 },
            callback: yFmt,
          },
          beginAtZero: true,
        },
      },
    },
  });
};

QB.charts.createStackedBar = function(ctx, labels, datasets, opts) {
  const isTokens = opts?.yFormat === 'tokens';
  const yFmt  = isTokens
    ? (v) => QB.fmtTokens(v)
    : (v) => '$' + (v < 0.01 ? Number(v).toFixed(3) : Number(v).toFixed(2));
  const tipFmt = isTokens
    ? (item) => ` ${item.dataset.label}: ${QB.fmtTokens(item.parsed.y)}`
    : (item) => ` ${item.dataset.label}: $${item.parsed.y < 0.01 ? item.parsed.y.toFixed(4) : item.parsed.y.toFixed(3)}`;
  return new Chart(ctx, {
    type: 'bar',
    data: { labels, datasets },
    plugins: [QB.charts.planChangePlugin],
    options: {
      ...(opts?.onClick ? { onClick: opts.onClick } : {}),
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 240 },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#252b36',
          borderColor: 'rgba(255,255,255,0.1)',
          borderWidth: 1,
          titleColor: '#c5cfdf',
          bodyColor: '#b4bdcb',
          padding: 8,
          callbacks: { label: tipFmt },
        },
        planChanges: { changes: (opts && opts.planChanges) || [] },
      },
      scales: {
        x: {
          stacked: true,
          grid: { display: false },
          border: { display: false },
          ticks: {
            color: QB.charts.mutedTextColor,
            font: { family: "'DM Sans', sans-serif", size: 11 },
            autoSkip: true,
            maxRotation: 0,
            maxTicksLimit: 10,
            callback(value) {
              const label = this.getLabelForValue(value);
              return /^\d{4}-\d{2}-\d{2}$/.test(label)
                ? new Date(label + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
                : label;
            },
          },
        },
        y: {
          stacked: true,
          grid: { color: 'rgba(255,255,255,0.03)' },
          border: { display: false },
          beginAtZero: true,
          ticks: {
            color: QB.charts.mutedTextColor,
            font: { family: "'DM Sans', sans-serif", size: 11 },
            callback: yFmt,
          },
        },
      },
    },
  });
};

QB.charts.createDoughnut = function(ctx, labels, data, colors, opts) {
  return new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels,
      datasets: [{ data, backgroundColor: colors, borderWidth: 0, hoverOffset: 4 }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '72%',
      animation: { duration: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 240 },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#252b36',
          borderColor: 'rgba(255,255,255,0.1)',
          borderWidth: 1,
          titleColor: '#c5cfdf',
          bodyColor: '#b4bdcb',
          filter: () => !(opts && opts.empty),
          callbacks: {
            label: (item) => ` ${item.label}: $${item.parsed.toFixed(2)}`,
          },
        },
      },
    },
  });
};

/** Draw the measured samples, ideal pace and projection on one weekly axis.
 * Neither switching the metric nor reaching the end of a dataset extends a
 * measured line through a period without observations. */
QB.weeklyBudgetChart = function (ctx, series, forecast, _windowEndIso, provider = 'claude', remaining, mode = 'remaining') {
  const convert = points => mode === 'used'
    ? points.map(p => ({ x: p.x, y: p.y === null ? null : 100 - p.y })) : points;
  const histData = convert(remaining.actual);
  const datasets = [{
    label: mode === 'used' ? 'Used' : 'Remaining',
    data: histData,
    borderColor: QB.providerColor(provider),
    backgroundColor: QB.providerColor(provider) + '18',
    borderWidth: 2,
    pointRadius: context => {
      const i = context.dataIndex;
      return histData[i - 1]?.y == null || histData[i + 1]?.y == null ? 2.5 : 0;
    },
    pointHitRadius: 5,
    pointBackgroundColor: QB.providerColor(provider),
    fill: true,
    tension: 0,
    spanGaps: false,
  }];
  if (remaining.projected.length) {
    datasets.push({
      label: forecast.primaryKind === 'profile' ? 'Weekly forecast' : 'Linear forecast',
      data: convert(remaining.projected),
      borderColor: forecast.primaryLastsUntilReset ? '#a4ed70' : '#ff938e',
      borderWidth: 2,
      borderDash: [6, 4],
      pointRadius: 0,
      fill: false,
    });
  }
  if (remaining.guide.length) datasets.push({
    label: 'Even use', data: convert(remaining.guide), borderColor: '#a4aebe',
    borderWidth: 1.5, borderDash: [2, 4], pointRadius: 0, fill: false,
  });
  const resetMs = series.fiveHourResets.map(t => Date.parse(t));
  const resetLines = {
    id: 'wbResetLines',
    afterDraw(chart) {
      const { ctx: c, chartArea, scales } = chart;
      if (!scales.x) return;
      c.save();
      const markers = (times, stroke, dash) => {
        c.strokeStyle = stroke;
        c.setLineDash(dash);
        for (const ms of times) {
          const x = scales.x.getPixelForValue(ms);
          if (!Number.isFinite(x) || x < chartArea.left || x > chartArea.right) continue;
          c.beginPath();
          c.moveTo(x, chartArea.top);
          c.lineTo(x, chartArea.bottom);
          c.stroke();
        }
      };
      markers(resetMs, 'rgba(139,144,160,0.3)', [3, 3]);
      markers(remaining.bonuses, '#ffc477', [5, 2]);
      c.restore();
    },
  };
  const xMax = remaining.guide.at(-1)?.x ?? histData.at(-1)?.x;
  const xMin = remaining.guide[0]?.x ?? Math.min(histData[0]?.x, xMax - 86400000);
  return new Chart(ctx, {
    type: 'line',
    data: { datasets },
    plugins: [resetLines],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      scales: {
        x: {
          type: 'linear',
          min: xMin,
          max: xMax,
          grid: { color: 'rgba(255,255,255,0.03)' },
          // Genau ein Tick je Kalendertag (lokale Mitternacht) erzwingen, damit
          // auch in schmalen Fenstern alle Wochentage sichtbar bleiben.
          afterBuildTicks: (scale) => {
            const { min, max } = scale;
            if (min == null || max == null) return;
            const ticks = [];
            const d = new Date(min);
            d.setHours(0, 0, 0, 0);
            if (d.getTime() < min) d.setDate(d.getDate() + 1);
            while (d.getTime() <= max) {
              ticks.push({ value: d.getTime() });
              d.setDate(d.getDate() + 1);
            }
            scale.ticks = ticks;
          },
          ticks: {
            color: '#a4aebe',
            font: { family: 'DM Sans', size: 11 },
            autoSkip: false, // kein automatisches Ausdünnen der Wochentags-Labels
            maxRotation: 0,
            minRotation: 0,
            callback: (v) => new Date(v).toLocaleDateString('en-US', { weekday: 'short' }),
          },
        },
        y: {
          min: 0,
          max: 100,
          grid: { color: 'rgba(255,255,255,0.03)' },
          ticks: { color: '#a4aebe', font: { family: 'DM Sans', size: 11 }, callback: (v) => `${v}%` },
        },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) => new Date(items[0].parsed.x).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit' }),
            label: (item) => `${item.dataset.label} · ${item.parsed.y.toFixed(1)}%`,
          },
        },
      },
    },
  });
};

// 100% gestapelte Balken für den Models-Tab. datasets[i].rawValues trägt die
// Absolutwerte für den Tooltip; data ist bereits in Prozent normalisiert.
QB.charts.createStacked100 = function(ctx, labels, datasets, opts) {
  // Format liegt in options.qbFormat, damit es bei chart.update() nach einem
  // Metrik-Wechsel mitwechseln kann (Closure würde das Erstellungsformat einfrieren).
  const fmtAbs = (chart, v) => chart.options.qbFormat === 'cost'
    ? '$' + (v < 0.01 ? Number(v).toFixed(4) : Number(v).toFixed(2))
    : QB.fmtTokens(v);
  return new Chart(ctx, {
    type: 'bar',
    data: { labels, datasets },
    options: {
      qbFormat: opts && opts.format === 'cost' ? 'cost' : 'tokens',
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 240 },
      interaction: { mode: 'index', intersect: false },
      datasets: { bar: { categoryPercentage: 1.0, barPercentage: 0.96 } },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#252b36',
          borderColor: 'rgba(255,255,255,0.1)',
          borderWidth: 1,
          titleColor: '#c5cfdf',
          bodyColor: '#b4bdcb',
          padding: 8,
          filter: (item) => item.parsed.y > 0,
          callbacks: {
            label: (item) => {
              const raw = item.dataset.rawValues ? item.dataset.rawValues[item.dataIndex] : 0;
              return ' ' + item.dataset.label + ': ' + fmtAbs(item.chart, raw) + ' (' + item.parsed.y.toFixed(1) + '%)';
            },
          },
        },
      },
      scales: {
        x: {
          stacked: true,
          grid: { display: false },
          border: { display: false },
          ticks: {
            color: '#a4aebe',
            font: { family: "'DM Sans', sans-serif", size: 11 },
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 10,
          },
        },
        y: {
          stacked: true,
          min: 0,
          max: 100,
          grid: { color: 'rgba(255,255,255,0.03)' },
          border: { display: false },
          ticks: {
            color: '#a4aebe',
            font: { family: "'DM Sans', sans-serif", size: 11 },
            stepSize: 25,
            callback: (v) => (v === 0 || v === 100 ? '' : v + '%'),
          },
        },
      },
    },
  });
};
