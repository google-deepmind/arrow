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
 * @fileoverview Thumbnail strip for choosing a scene, as on the D4RT page.
 * Implemented as an ARIA radio group: arrow keys move the selection, Tab
 * leaves the group.
 */

/**
 * @typedef {{slug: string, title: string, thumbnail: string}}
 */
let SceneSummary;

/** Radio group of scene thumbnails. */
export class SceneSelector {
  /**
   * @param {!HTMLElement} container Empty element that becomes the group.
   * @param {!Array<!SceneSummary>} scenes
   * @param {{label: string, onSelect: function(number): void}} options
   */
  constructor(container, scenes, {label, onSelect}) {
    if (!scenes.length) throw new Error('SceneSelector needs at least one scene');
    this.onSelect = onSelect;
    this.selectedIndex = -1;
    container.setAttribute('role', 'radiogroup');
    container.setAttribute('aria-label', label);
    this.buttons = scenes.map((scene, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'scene-option';
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', 'false');
      button.tabIndex = -1;
      const image = document.createElement('img');
      image.src = scene.thumbnail;
      image.alt = '';
      image.width = 96;
      image.height = 96;
      image.loading = 'lazy';
      image.decoding = 'async';
      const title = document.createElement('span');
      title.textContent = scene.title;
      button.append(image, title);
      button.addEventListener('click', () => this.select(index));
      button.addEventListener('keydown', (event) => this.onKeyDown(event, index));
      return button;
    });
    container.replaceChildren(...this.buttons);
  }

  /**
   * Selects scene `index` and reports it, unless it is already selected.
   * @param {number} index
   * @param {{moveFocus: (boolean|undefined)}=} options
   */
  select(index, {moveFocus = false} = {}) {
    if (!this.buttons[index]) throw new RangeError(`No scene ${index}`);
    if (moveFocus) this.buttons[index].focus();
    if (index === this.selectedIndex) return;
    this.selectedIndex = index;
    this.buttons.forEach((button, buttonIndex) => {
      const selected = buttonIndex === index;
      button.setAttribute('aria-checked', String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    this.onSelect(index);
  }

  /**
   * @param {!KeyboardEvent} event
   * @param {number} index Index of the focused option.
   */
  onKeyDown(event, index) {
    const count = this.buttons.length;
    const targets = {
      ArrowRight: index + 1,
      ArrowDown: index + 1,
      ArrowLeft: index - 1,
      ArrowUp: index - 1,
      Home: 0,
      End: count - 1,
    };
    if (!(event.key in targets)) return;
    event.preventDefault();
    this.select((targets[event.key] + count) % count, {moveFocus: true});
  }
}
