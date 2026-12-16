/* global QB */
'use strict';

window.QB = window.QB || {};
QB.charts = QB.charts || {};
QB.charts.mutedTextColor = '#a4aebe';

// Zeichnet vertikale Linien + Labels an Plan-Wechselpunkten.
// changes: [{ label, _index }] — _index = Position auf der Kategorie-X-Achse.
QB.charts.planChangePlugin = {
  id: 'planChanges',
  afterDatasetsDraw(chart, _args, opts) {
    const changes = opts && opts.changes;
    if (!Array.isArray(changes) || !changes.length) return;
    const { ctx, chartArea: { top, bottom }, scales: { x } } = chart;
    ctx.save();
    for (const ch of changes) {
      if (ch._index == null) continue;
      const px = x.getPixelForValue(ch._index);
      if (px == null || isNaN(px)) continue;
      ctx.strokeStyle = 'rgba(180,200,216,0.45)';
      ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, bottom); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(180,200,216,0.9)';
      ctx.font = "9px 'DM Sans', system-ui, sans-serif";
      ctx.save(); ctx.translate(px + 3, top + 4); ctx.fillText(ch.label, 0, 0); ctx.restore();
    }
    ctx.restore();
  },
};

// Bildet planChanges (mit `day`: YYYY-MM-DD) auf Bucket-Indizes ab.
// dayKeys = die Labels/Buckets der X-Achse (für daily = YYYY-MM-DD).
QB.charts.mapChangesToIndex = function(changes, dayKeys) {
  if (!Array.isArray(changes)) return [];
  return changes.map(ch => {
    let idx = dayKeys.findIndex(d => d >= ch.day);
    if (idx === -1) idx = dayKeys.length - 1;
    return { label: ch.label, _index: idx };
  }).filter(c => c._index >= 0);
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
               :          (v, _index, ticks) => {
                   const steps = (ticks || []).slice(1).map((tick, i) => Math.abs(tick.value - ticks[i].value)).filter(step => step > 0);
                   const step = steps.length ? Math.min(...steps) : (Math.abs(Number(v)) < 1 ? 0.01 : 1);
                   let digits = 0;
                   while (digits < 6 && Math.abs(step - Number(step.toFixed(digits))) > 1e-9 * Math.max(1, step)) digits++;
                   return '$' + Number(v).toFixed(digits);
                 };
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
          grid: { color: '#303541' },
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
          grid: { color: 'rgba(255,255,255,0.04)' },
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

/**
 * Weekly-Budget-Verlauf: kumulierte Weekly-% über das aktuelle Fenster,
 * gestrichelte Projektion bis zur Prognose, vertikale 5h-Reset-Marker.
 */
QB.weeklyBudgetChart = function (ctx, series, forecast, windowEndIso, provider = 'claude') {
  const histData = series.points.map(p => ({ x: new Date(p.t).getTime(), y: p.weeklyPct }));
  const datasets = [{
    label: 'Weekly',
    data: histData,
    borderColor: QB.providerColor(provider),
    backgroundColor: QB.providerColor(provider) + '18',
    borderWidth: 2,
    pointRadius: 0,
    fill: true,
    tension: 0.2,
    spanGaps: false, // null-Punkte (Lücke/Reset) unterbrechen Linie + Fläche
  }];
  const projected = forecast?.projection?.map(p => ({ x: p.t, y: p.weeklyPct }));
  if (histData.length && (projected?.length > 1 || (forecast?.primaryAt && !forecast.primaryLastsUntilReset))) {
    const last = histData[histData.length - 1];
    datasets.push({
      label: 'Weekly forecast',
      data: projected?.length > 1 ? projected : [last, { x: Date.parse(forecast.primaryAt), y: 100 }],
      borderColor: forecast.primaryLastsUntilReset ? '#a4ed70' : '#ff938e',
      borderWidth: 1.5,
      borderDash: [5, 4],
      pointRadius: 0,
      fill: false,
    });
  }
  const resetMs = series.fiveHourResets.map(t => new Date(t).getTime());
  const resetLines = {
    id: 'wbResetLines',
    afterDraw(chart) {
      const { ctx: c, chartArea, scales } = chart;
      if (!scales.x) return;
      c.save();
      c.strokeStyle = 'rgba(139,144,160,0.35)';
      c.setLineDash([3, 3]);
      for (const ms of resetMs) {
        const x = scales.x.getPixelForValue(ms);
        if (x < chartArea.left || x > chartArea.right) continue;
        c.beginPath();
        c.moveTo(x, chartArea.top);
        c.lineTo(x, chartArea.bottom);
        c.stroke();
      }
      c.restore();
    },
  };
  const xMax = windowEndIso ? new Date(windowEndIso).getTime() : undefined;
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
          min: histData.length > 0 ? histData[0].x : undefined,
          max: xMax,
          grid: { color: 'rgba(255,255,255,0.04)' },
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
          grid: { color: 'rgba(255,255,255,0.04)' },
          ticks: { color: '#a4aebe', font: { family: 'DM Sans', size: 11 }, callback: (v) => `${v}%` },
        },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) => new Date(items[0].parsed.x).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit' }),
            label: (item) => `${item.parsed.y.toFixed(1)} %`,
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
          grid: { color: 'rgba(255,255,255,0.04)' },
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
