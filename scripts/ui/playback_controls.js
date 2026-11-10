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
 * @fileoverview Play/pause button, frame scrubber and frame label, wired to a
 * FrameClock. The markup lives in index.html:
 *
 *   <div class="playback">
 *     <button data-role="play">…</button>
 *     <input type="range" data-role="scrubber">
 *     <output data-role="frame-label"></output>
 *   </div>
 */

import {requireElement} from './dom_helpers.js';

/** Controls for one FrameClock. */
export class PlaybackControls {
  /**
   * @param {!HTMLElement} container
   * @param {!Object} clock A FrameClock.
   */
  constructor(container, clock) {
    this.clock = clock;
    this.button = requireElement(container, '[data-role="play"]');
    this.scrubber = /** @type {!HTMLInputElement} */ (
        requireElement(container, '[data-role="scrubber"]'));
    this.label = requireElement(container, '[data-role="frame-label"]');
    this.scrubber.min = '0';
    this.scrubber.max = String(clock.lastFrameIndex);
    this.scrubber.step = '1';
    clock.addEventListener('frame',
                           (event) => this.showFrame(event.detail.frameIndex));
    clock.addEventListener('playstate', () => this.showPlayState());
    this.button.addEventListener('click', () => clock.togglePlay());
    this.scrubber.addEventListener('input',
                                   () => clock.seek(Number(this.scrubber.value)));
    this.showFrame(clock.frameIndex);
    this.showPlayState();
  }

  /**
   * @param {number} frameIndex
   */
  showFrame(frameIndex) {
    const frameNumber = frameIndex + 1;
    this.scrubber.value = String(frameIndex);
    this.scrubber.setAttribute(
        'aria-valuetext', `Frame ${frameNumber} of ${this.clock.frameCount}`);
    this.label.textContent = `frame ${frameNumber} / ${this.clock.frameCount}`;
  }

  /** Mirrors the clock's play intent on the button. */
  showPlayState() {
    const playing = this.clock.isPlaying;
    this.button.dataset.playing = String(playing);
    this.button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  }
}
