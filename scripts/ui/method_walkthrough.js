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
 * @fileoverview Step-by-step walkthrough of the architecture figure (Fig. 2).
 *
 * Markup: a `.walkthrough-figure` with an `img` and a `.walkthrough-highlight`,
 * a `.walkthrough-steps` list of buttons, and one `.walkthrough-body` per step
 * whose `data-box="left top right bottom"` gives the step's region as
 * fractions of the figure. Without JavaScript every body is shown in order.
 * With it, the steps become tabs: the active body is shown, the highlight
 * frame moves over its region and dims the rest of the figure, and
 * Previous/Next, the arrow keys or a click on the figure change steps.
 * Until the visitor interacts, the steps also advance on their own while the
 * figure is on screen (not under prefers-reduced-motion).
 */

import {requireElement, requireElements} from './dom_helpers.js';

const AUTO_ADVANCE_MILLISECONDS = 10000;
/** Events inside the walkthrough that end the automatic cycling for good. */
const STOP_EVENT_TYPES = ['pointerdown', 'keydown', 'focusin'];

/**
 * @param {!HTMLElement} body
 * @return {!Array<number>} [left, top, right, bottom] as fractions.
 */
function parseBox(body) {
  const box = (body.dataset.box || '').trim().split(/\s+/).map(Number);
  const [left, top, right, bottom] = box;
  const valid = box.length === 4 &&
      box.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) &&
      left < right && top < bottom;
  if (!valid) throw new Error(`Invalid data-box "${body.dataset.box}" on #${body.id}`);
  return box;
}

/**
 * @param {number} fraction
 * @return {string}
 */
function percent(fraction) {
  return `${(fraction * 100).toFixed(2)}%`;
}

/**
 * Mounts the walkthrough.
 * @param {!HTMLElement} root The `[data-walkthrough]` element.
 */
export function mount(root) {
  const figure = requireElement(root, '.walkthrough-figure');
  const highlight = requireElement(figure, '.walkthrough-highlight');
  const tabList = requireElement(root, '.walkthrough-steps');
  const bodies = [...root.querySelectorAll('.walkthrough-body')];
  if (!bodies.length) throw new Error('The walkthrough has no steps');
  const tabs = requireElements(tabList, 'button', bodies.length);
  const previousButton = requireElement(root, '[data-role="previous"]');
  const nextButton = requireElement(root, '[data-role="next"]');
  const readout = requireElement(root, '[data-role="step-readout"]');
  const boxes = bodies.map(parseBox);

  tabList.setAttribute('role', 'tablist');
  tabs.forEach((tab, index) => {
    const body = bodies[index];
    if (!tab.id || !body.id) throw new Error('Walkthrough tabs and bodies need ids');
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', body.id);
    body.setAttribute('role', 'tabpanel');
    body.setAttribute('aria-labelledby', tab.id);
    body.tabIndex = 0;
  });
  let activeIndex = 0;

  /**
   * @param {number} index
   * @param {{moveFocus: (boolean|undefined)}=} options
   */
  const activate = (index, {moveFocus = false} = {}) => {
    activeIndex = index;
    tabs.forEach((tab, tabIndex) => {
      const isActive = tabIndex === index;
      tab.setAttribute('aria-selected', String(isActive));
      tab.tabIndex = isActive ? 0 : -1;
      bodies[tabIndex].hidden = !isActive;
    });
    const [left, top, right, bottom] = boxes[index];
    const isFullDiagram = left === 0 && top === 0 && right === 1 && bottom === 1;
    highlight.style.setProperty('--box-left', percent(left));
    highlight.style.setProperty('--box-top', percent(top));
    highlight.style.setProperty('--box-width', percent(right - left));
    highlight.style.setProperty('--box-height', percent(bottom - top));
    highlight.style.borderColor = isFullDiagram ? 'transparent' : '';
    readout.textContent = `${index + 1} / ${tabs.length}`;
    previousButton.disabled = index === 0;
    nextButton.disabled = index === tabs.length - 1;
    if (moveFocus) tabs[index].focus();
  };

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activate(index));
  });
  previousButton.addEventListener('click', () => activate(activeIndex - 1));
  nextButton.addEventListener('click', () => activate(activeIndex + 1));
  tabList.addEventListener('keydown', (event) => {
    const last = tabs.length - 1;
    const targets = {
      ArrowLeft: Math.max(0, activeIndex - 1),
      ArrowUp: Math.max(0, activeIndex - 1),
      ArrowRight: Math.min(last, activeIndex + 1),
      ArrowDown: Math.min(last, activeIndex + 1),
      Home: 0,
      End: last,
    };
    if (!(event.key in targets)) return;
    event.preventDefault();
    activate(targets[event.key], {moveFocus: true});
  });
  figure.addEventListener('click', (event) => {
    const bounds = figure.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    let bestHit = -1;
    let bestArea = Infinity;
    boxes.forEach(([left, top, right, bottom], index) => {
      if (x >= left && x <= right && y >= top && y <= bottom) {
        const area = (right - left) * (bottom - top);
        if (area < bestArea) {
          bestArea = area;
          bestHit = index;
        }
      }
    });
    if (bestHit >= 0) activate(bestHit);
  });

  root.classList.add('is-interactive');
  activate(0);
  startAutoCycle(root, tabs.length, () => activeIndex,
                 (index) => activate(index));
}

/**
 * Advances the walkthrough every AUTO_ADVANCE_MILLISECONDS while it is at
 * least half on screen and the tab is visible, wrapping after the last step.
 * Any pointer press, key press or focus inside the walkthrough stops it for
 * good. Does nothing under prefers-reduced-motion.
 * @param {!HTMLElement} root
 * @param {number} stepCount
 * @param {function(): number} getActiveIndex
 * @param {function(number): void} activate
 */
function startAutoCycle(root, stepCount, getActiveIndex, activate) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  root.style.setProperty('--cycle-duration', `${AUTO_ADVANCE_MILLISECONDS}ms`);
  root.classList.add('is-cycling', 'is-cycle-paused');
  let remaining = AUTO_ADVANCE_MILLISECONDS;
  let startedAt = 0;
  let timer = 0;
  let isOnScreen = false;
  let stopped = false;

  const pause = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
    remaining = Math.max(0, remaining - (performance.now() - startedAt));
    root.classList.add('is-cycle-paused');
  };
  const advance = () => {
    timer = 0;
    remaining = AUTO_ADVANCE_MILLISECONDS;
    activate((getActiveIndex() + 1) % stepCount);
    resume();
  };
  const resume = () => {
    if (stopped || timer || !isOnScreen || document.hidden) return;
    startedAt = performance.now();
    timer = setTimeout(advance, remaining);
    root.classList.remove('is-cycle-paused');
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    timer = 0;
    root.classList.remove('is-cycling', 'is-cycle-paused');
    observer.disconnect();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    for (const type of STOP_EVENT_TYPES) {
      root.removeEventListener(type, stop, {capture: true});
    }
  };
  const onVisibilityChange = () => (document.hidden ? pause() : resume());

  const observer = new IntersectionObserver((entries) => {
    isOnScreen = entries[entries.length - 1].intersectionRatio >= 0.99;
    if (isOnScreen) {
      resume();
    } else {
      pause();
    }
  }, {threshold: [0, 0.99, 1]});
  observer.observe(requireElement(root, '.walkthrough-steps'));
  document.addEventListener('visibilitychange', onVisibilityChange);
  for (const type of STOP_EVENT_TYPES) {
    root.addEventListener(type, stop, {capture: true});
  }
}
