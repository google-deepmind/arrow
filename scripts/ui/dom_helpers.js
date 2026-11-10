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
 * @fileoverview Small DOM utilities shared by the page modules.
 */

/** Live media query; read `.matches` at the moment of use. */
export const prefersReducedMotion =
    window.matchMedia('(prefers-reduced-motion: reduce)');

/**
 * Returns the first element under `root` matching `selector`, or throws: the
 * page markup and the scripts must agree.
 * @param {!ParentNode} root
 * @param {string} selector
 * @return {!HTMLElement}
 */
export function requireElement(root, selector) {
  const element = root.querySelector(selector);
  if (!element) throw new Error(`Missing element ${selector}`);
  return /** @type {!HTMLElement} */ (element);
}

/**
 * Returns all elements under `root` matching `selector`; throws unless there
 * are exactly `expectedCount`.
 * @param {!ParentNode} root
 * @param {string} selector
 * @param {number} expectedCount
 * @return {!Array<!HTMLElement>}
 */
export function requireElements(root, selector, expectedCount) {
  const elements = [...root.querySelectorAll(selector)];
  if (elements.length !== expectedCount) {
    throw new Error(`Expected ${expectedCount} × ${selector}, found ` +
                    `${elements.length}`);
  }
  return /** @type {!Array<!HTMLElement>} */ (elements);
}

/**
 * Marks one of a group of toggle buttons as pressed.
 * @param {!Array<!HTMLElement>} buttons
 * @param {string} attribute Data attribute holding each button's value.
 * @param {string} value
 */
export function setPressedButton(buttons, attribute, value) {
  for (const button of buttons) {
    button.setAttribute('aria-pressed', String(button.dataset[attribute] === value));
  }
}
