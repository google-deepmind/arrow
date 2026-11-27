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
 * @fileoverview Boot script.
 *
 * Fetches the scene manifest once, mounts each interactive section shortly
 * before it scrolls into view (its module is only downloaded then), and wires
 * the small page behaviours: the nav rule once scrolled, reveal-on-scroll,
 * and the BibTeX copy button. Every page element works
 * without this script except the interactive demos.
 */

import {prefersReducedMotion} from './ui/dom_helpers.js';

/** Sections mount this far before they enter the viewport. */
const MOUNT_ROOT_MARGIN = '600px 0px';

/** Demo modules by `data-demo` value; each exports mount(root, manifest). */
const DEMO_MODULES = {
  'hero': () => import('./demos/hero_stage.js'),
  'd4rt-comparison': () => import('./demos/d4rt_comparison_demo.js'),
  'segmentation': () => import('./demos/segmentation_demo.js'),
  'object-motion': () => import('./demos/object_motion_demo.js'),
  'frozen-time': () => import('./demos/frozen_time_demo.js'),
};

/** Static sections by selector; each module exports mount(root). */
const SECTION_MODULES = {
  '[data-walkthrough]': () => import('./ui/method_walkthrough.js?v=2'),
  '[data-benchmarks]': () => import('./ui/benchmark_charts.js?v=4'),
};

const DEFAULT_ASSETS_BASE = 'https://storage.googleapis.com/arrow-dart-assets';
const assetsOverride =
    (new URLSearchParams(window.location.search).get('assets') || '')
        .replace(/\/+$/, '');

if (assetsOverride) {
  for (const video of document.querySelectorAll('video')) {
    for (const attribute of ['src', 'poster']) {
      const value = video.getAttribute(attribute);
      if (value && value.startsWith(`${DEFAULT_ASSETS_BASE}/`)) {
        video.setAttribute(
            attribute,
            `${assetsOverride}/${value.slice(DEFAULT_ASSETS_BASE.length + 1)}`);
      }
    }
  }
}

const manifestPromise = fetch('data/scenes.json')
    .then((response) => {
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} for data/scenes.json`);
      }
      return response.text();
    })
    .then((text) => {
      const rewritten = assetsOverride ?
          text.replaceAll(`${DEFAULT_ASSETS_BASE}/`, `${assetsOverride}/`) :
          text;
      return JSON.parse(rewritten);
    });

/**
 * Shows a failure inside the section it broke.
 * @param {!HTMLElement} root
 * @param {!Error} error
 */
function showMountError(root, error) {
  const notice = document.createElement('p');
  notice.className = 'panel-notice mount-error';
  notice.setAttribute('role', 'alert');
  notice.textContent =
      `This interactive section failed to load: ${error.message}`;
  root.append(notice);
}

/**
 * Calls `mount(element)` once for each element, when it nears the viewport.
 * @param {!Array<!HTMLElement>} elements
 * @param {function(!HTMLElement): !Promise<void>} mount
 */
function mountWhenNear(elements, mount) {
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      mount(/** @type {!HTMLElement} */ (entry.target));
    }
  }, {rootMargin: MOUNT_ROOT_MARGIN});
  for (const element of elements) observer.observe(element);
}

/**
 * @param {!HTMLElement} root
 * @param {function(): !Promise<!Object>} loadModule
 * @param {!Array<*>} mountArguments Extra arguments after `root`.
 */
async function mountSection(root, loadModule, mountArguments) {
  try {
    const module = await loadModule();
    module.mount(root, ...mountArguments);
  } catch (error) {
    showMountError(root, error);
    throw error;
  }
}

/** Mounts the demos and lazy sections. */
function mountInteractiveSections() {
  mountWhenNear([...document.querySelectorAll('[data-demo]')], async (root) => {
    const loadModule = DEMO_MODULES[root.dataset.demo];
    if (!loadModule) {
      const error = new Error(`Unknown demo "${root.dataset.demo}"`);
      showMountError(root, error);
      throw error;
    }
    let manifest;
    try {
      manifest = await manifestPromise;
    } catch (error) {
      showMountError(root, error);
      throw error;
    }
    await mountSection(root, loadModule, [manifest]);
  });
  for (const [selector, loadModule] of Object.entries(SECTION_MODULES)) {
    mountWhenNear([...document.querySelectorAll(selector)],
                  (root) => mountSection(root, loadModule, []));
  }
}

/** Draws the nav's bottom rule once the page is scrolled. */
function trackNavScroll() {
  const nav = document.querySelector('[data-nav]');
  const sentinel = document.querySelector('[data-nav-sentinel]');
  if (!nav || !sentinel) throw new Error('Missing nav or nav sentinel');
  new IntersectionObserver((entries) => {
    nav.classList.toggle('is-scrolled', !entries[entries.length - 1].isIntersecting);
  }).observe(sentinel);
}

/**
 * @param {!Element} element
 * @return {boolean} Whether the element starts below the first screen.
 */
function isBelowFold(element) {
  return element.getBoundingClientRect().top > window.innerHeight;
}

/**
 * Fades in `.reveal` blocks as they enter. Only blocks that start below the
 * first screen are hidden, so nothing flashes and nothing stays hidden if
 * this script fails.
 */
function revealOnScroll() {
  if (prefersReducedMotion.matches) return;
  const pending = [...document.querySelectorAll('.reveal')].filter(isBelowFold);
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      entry.target.classList.remove('is-pending');
    }
  }, {rootMargin: '0px 0px -8% 0px'});
  for (const element of pending) {
    element.classList.add('is-pending');
    observer.observe(element);
  }
}

/** Copies the BibTeX entry, or selects it where the clipboard is blocked. */
function wireCopyButtons() {
  for (const button of document.querySelectorAll('[data-copy-target]')) {
    const source = document.querySelector(button.dataset.copyTarget);
    const status = button.parentElement.querySelector('[data-role="copy-status"]');
    if (!source) throw new Error('Copy button without source');
    let copyResetTimer = 0;
    const markCopied = () => {
      button.dataset.copied = 'true';
      if (status) status.textContent = 'Copied.';
      clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        delete button.dataset.copied;
      }, 1600);
    };
    const fallbackCopy = (text) => {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.append(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      textarea.remove();
      return copied;
    };
    const selectSource = () => {
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
      if (status) {
        status.textContent = `Selected. Press ${isMac ? '⌘' : 'Ctrl'}+C to copy.`;
      }
    };
    button.addEventListener('click', async () => {
      const text = source.textContent;
      if (navigator.clipboard && window.isSecureContext) {
        try {
          await navigator.clipboard.writeText(text);
          markCopied();
          return;
        } catch (error) {
          console.warn('Clipboard API failed; trying fallback.', error);
        }
      }
      if (fallbackCopy(text)) {
        markCopied();
      } else {
        selectSource();
      }
    });
  }
}

/** Prevents right-click save/download menus on interactive demo media. */
function disableDemoMediaContextMenu() {
  const mediaSelector = [
    'video',
    'canvas',
    '.scene-option',
    '.stage-input',
    '.video-panel',
    '.video-stack',
    '.motion-panel',
  ].join(', ');
  document.addEventListener('contextmenu', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('[data-demo]') &&
        target.closest(mediaSelector)) {
      event.preventDefault();
    }
  });
}

trackNavScroll();
revealOnScroll();
wireCopyButtons();
disableDemoMediaContextMenu();
mountInteractiveSections();
