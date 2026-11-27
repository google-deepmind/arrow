/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @fileoverview Horizontal bar charts built from the benchmark tables.
 *
 * The HTML tables are the single source of truth. A chart element
 * `[data-chart][data-table="#id"][data-keys="key,key"]` draws one group per
 * key, with one bar per table row that reports a value for that key. Rows
 * carry `data-kind` (ours | ours-outline | baseline | closed) and `data-label`; header and
 * data cells carry `data-key`. "–" means "not reported"; any other
 * non-numeric cell is an error. Values are printed exactly as in the table.
 * Bars share one scale per chart and grow in when the chart scrolls into view.
 */

import {prefersReducedMotion} from './dom_helpers.js';

const ROW_KINDS = ['ours', 'ours-outline', 'baseline', 'closed'];
const NOT_REPORTED = new Set(['–', '—']);
const SCALE_STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/**
 * @param {!Element} cell
 * @return {?{value: number, text: string}} Null when not reported.
 */
function parseCell(cell) {
  const text = cell.textContent.trim();
  if (NOT_REPORTED.has(text)) return null;
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new Error(`Unparseable benchmark cell "${text}"`);
  }
  return {value: Number(text), text};
}

/**
 * Smallest "round" number (1, 1.5, 2, 2.5, 3, 4, 5, 6 or 8 times a power of
 * ten) that is at least `value`.
 * @param {number} value Positive.
 * @return {number}
 */
function roundCeiling(value) {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const step = SCALE_STEPS.find((candidate) => candidate * magnitude >= value);
  return step * magnitude;
}

/**
 * @param {string} tagName
 * @param {string} className
 * @param {string=} text
 * @return {!HTMLElement}
 */
function createElement(tagName, className, text = '') {
  const element = document.createElement(tagName);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

/**
 * @param {{label: string, href: ?string, linkText: ?string}} entry
 * @return {!HTMLElement}
 */
function createChartLabel(entry) {
  const labelElement = createElement('span', 'chart-label');
  if (entry.href && entry.linkText && entry.label.startsWith(entry.linkText)) {
    const anchor = createElement('a', '', entry.linkText);
    anchor.href = entry.href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    labelElement.append(anchor, entry.label.slice(entry.linkText.length));
  } else {
    labelElement.textContent = entry.label;
  }
  return labelElement;
}

/**
 * Reads the rows of `table` that report `key`, 4RROW first, then by kind.
 * @param {!HTMLTableElement} table
 * @param {string} key
 * @return {!Array<{kind: string, label: string, href: ?string, linkText: ?string, value: number, text: string}>}
 */
function readSeries(table, key) {
  const rows = [...table.querySelectorAll('tbody tr[data-kind]')];
  const series = [];
  for (const row of rows) {
    const kind = row.dataset.kind;
    const label = row.dataset.label;
    if (!ROW_KINDS.includes(kind)) throw new Error(`Unknown row kind "${kind}"`);
    if (!label) throw new Error(`Benchmark row without data-label in #${table.id}`);
    const cell = row.querySelector(`[data-key="${key}"]`);
    if (!cell) throw new Error(`Row "${label}" of #${table.id} has no "${key}" cell`);
    const parsed = parseCell(cell);
    const link = row.querySelector('th a');
    const href = link ? link.getAttribute('href') : null;
    const linkText = link ? link.textContent.trim() : null;
    if (parsed) series.push({kind, label, href, linkText, ...parsed});
  }
  if (!series.length) throw new Error(`No values for "${key}" in #${table.id}`);
  return ROW_KINDS.flatMap(
      (kind) => series.filter((entry) => entry.kind === kind));
}

/**
 * Builds one chart.
 * @param {!HTMLElement} container
 */
function buildChart(container) {
  const table = document.querySelector(container.dataset.table);
  if (!(table instanceof HTMLTableElement)) {
    throw new Error(`Chart table ${container.dataset.table} not found`);
  }
  const groups = container.dataset.keys.split(',').map((key) => {
    const header = table.querySelector(`thead [data-key="${key}"]`);
    if (!header) throw new Error(`#${table.id} has no header for "${key}"`);
    return {
      label: header.dataset.chartLabel || header.textContent.trim(),
      series: readSeries(table, key),
    };
  });
  const maximum = roundCeiling(Math.max(
      ...groups.flatMap((group) => group.series.map((entry) => entry.value))));
  let rowIndex = 0;
  const groupElements = groups.map((group) => {
    const groupElement = createElement('div', 'chart-group');
    groupElement.append(createElement('p', 'chart-group-label', group.label));
    for (const entry of group.series) {
      const row = createElement('div', 'chart-row');
      row.dataset.kind = entry.kind;
      const track = createElement('span', 'chart-track');
      const bar = createElement('span', 'chart-bar');
      bar.style.setProperty('--value', String(entry.value / maximum));
      bar.style.setProperty('--row', String(rowIndex++));
      track.append(bar);
      row.append(createChartLabel(entry), track,
                 createElement('span', 'chart-value', entry.text));
      groupElement.append(row);
    }
    return groupElement;
  });
  container.replaceChildren(...groupElements);
}

/**
 * Builds every chart under `root` and grows the bars in on first sight.
 * @param {!HTMLElement} root
 */
export function mount(root) {
  const charts = [...root.querySelectorAll('[data-chart]')];
  if (!charts.length) throw new Error('No [data-chart] elements to build');
  for (const chart of charts) buildChart(chart);
  if (prefersReducedMotion.matches) return;
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      entry.target.classList.remove('is-pending');
    }
  }, {rootMargin: '0px 0px -15% 0px'});
  for (const chart of charts) {
    chart.classList.add('is-pending');
    observer.observe(chart);
  }
}
