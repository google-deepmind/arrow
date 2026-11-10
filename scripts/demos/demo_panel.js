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
 * @fileoverview Pieces shared by the interactive demos: visible notices,
 * renderer creation with a WebGL fallback, load lines, error reporting for
 * streams and videos, and visibility tracking.
 *
 * Failures are never silent: they are logged and shown inside the panel they
 * affect, while the rest of the demo (videos, controls) keeps working.
 */

import {FrameClock} from '../media/frame_clock.js';
import {prefersReducedMotion, requireElement} from '../ui/dom_helpers.js';
import {PlaybackControls} from '../ui/playback_controls.js';
import {PointCloudRenderer, WebGlUnavailableError} from '../webgl/point_cloud_renderer.js';

/** Pause on the last frame before looping, as in the supplementary material. */
const DEFAULT_LOOP_PAUSE_MILLISECONDS = 1000;

/**
 * Shows `message` over `panel`, replacing an earlier notice.
 * @param {!HTMLElement} panel
 * @param {string} message
 */
export function showPanelNotice(panel, message) {
  let notice = panel.querySelector(':scope > .panel-notice');
  if (!notice) {
    notice = document.createElement('p');
    notice.className = 'panel-notice';
    notice.setAttribute('role', 'status');
    panel.append(notice);
  }
  notice.textContent = message;
}

/**
 * @param {!HTMLElement} panel
 */
export function clearPanelNotice(panel) {
  panel.querySelector(':scope > .panel-notice')?.remove();
}

/**
 * Creates a renderer, or shows a notice and returns null when the browser has
 * no WebGL 2. Any other error propagates.
 * @param {!HTMLCanvasElement} canvas
 * @param {!HTMLElement} panel Panel that receives notices.
 * @param {!Object=} options PointCloudRenderer options (without callbacks).
 * @return {?PointCloudRenderer}
 */
export function createRendererWithFallback(canvas, panel, options = {}) {
  try {
    return new PointCloudRenderer(canvas, {
      ...options,
      onContextLost: () => showPanelNotice(
          panel, 'The 3D view lost its graphics context. It comes back as ' +
                     'soon as the browser restores it.'),
      onContextRestored: () => clearPanelNotice(panel),
    });
  } catch (error) {
    if (!(error instanceof WebGlUnavailableError)) throw error;
    console.error(error);
    canvas.hidden = true;
    showPanelNotice(panel, 'This 3D view needs WebGL 2, which this browser ' +
                               'does not provide. The videos still play.');
    return null;
  }
}

/**
 * Calls `callback(isVisible)` whenever any part of `element` enters or leaves
 * the viewport.
 * @param {!Element} element
 * @param {function(boolean): void} callback
 * @return {function(): void} Stops observing.
 */
export function observeVisibility(element, callback) {
  const observer = new IntersectionObserver((entries) => {
    callback(entries[entries.length - 1].isIntersecting);
  });
  observer.observe(element);
  return () => observer.disconnect();
}

/**
 * Drives a thin load line from the combined download progress of `streams`
 * and hides it once all of them are complete.
 * @param {!HTMLElement} line Element with one child bar.
 * @param {!Array<!Object>} streams SceneStreams.
 * @return {function(): void} Unbinds.
 */
export function bindLoadLine(line, streams) {
  const bar = /** @type {!HTMLElement} */ (line.firstElementChild);
  if (!bar) throw new Error('Load line needs a bar element');
  const totalBytes = streams.reduce(
      (sum, stream) => sum + stream.expectedTransferBytes, 0);
  const update = () => {
    const receivedBytes = streams.reduce(
        (sum, stream) => sum + stream.progress * stream.expectedTransferBytes, 0);
    const complete = streams.every((stream) => stream.isComplete);
    bar.style.transform = `scaleX(${(receivedBytes / totalBytes).toFixed(4)})`;
    line.hidden = complete;
  };
  const unsubscribers = streams.map(
      (stream) => stream.observe({onProgress: update, onDone: update}));
  update();
  return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
}

/**
 * Shows stream failures in `panel`.
 * @param {!Object} stream A SceneStream.
 * @param {!HTMLElement} panel
 * @return {function(): void} Unbinds.
 */
export function watchStreamErrors(stream, panel) {
  return stream.observe({
    onError: (error) => showPanelNotice(
        panel, `The 3D data could not be loaded: ${error.message}`),
  });
}

/**
 * Shows video failures in `panel`.
 * @param {!HTMLVideoElement} video
 * @param {!HTMLElement} panel
 */
export function watchVideoErrors(video, panel) {
  video.addEventListener('error', () => {
    const detail = video.error ?
        (video.error.message || `media error ${video.error.code}`) :
        'unknown error';
    console.error(`Video failed: ${video.currentSrc}`, video.error);
    showPanelNotice(panel, `The video could not be loaded (${detail}).`);
  });
}

/**
 * Points a video at one clip of scenes.json ({video, poster}).
 * @param {!HTMLVideoElement} video
 * @param {{video: string, poster: string}} clip
 */
export function setVideoClip(video, clip) {
  video.poster = clip.poster;
  video.preload = 'auto';
  video.src = clip.video;
}

/**
 * Coalesces repeated update requests into one call per animation frame.
 * @param {function(): void} callback
 * @return {function(): void} Schedules `callback`.
 */
export function perAnimationFrame(callback) {
  let scheduled = false;
  return () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      callback();
    });
  };
}

/**
 * Creates the FrameClock of a demo, wires the `.playback` controls inside
 * `root` and pauses the clock while `root` is off screen. Without videos the
 * clock runs in timer mode until `clock.setVideos` is called.
 * @param {!HTMLElement} root
 * @param {{frame_count: number, frames_per_second: number}} manifest
 * @param {{
 *   loopPauseMilliseconds: (number|undefined),
 *   isFrameReady: (function(number): boolean|undefined),
 * }=} options
 * @return {!FrameClock}
 */
export function createDemoClock(root, manifest, {
  loopPauseMilliseconds = DEFAULT_LOOP_PAUSE_MILLISECONDS,
  isFrameReady = undefined,
} = {}) {
  const clock = new FrameClock({
    frameCount: manifest.frame_count,
    framesPerSecond: manifest.frames_per_second,
    loopPauseMilliseconds,
    isFrameReady,
  });
  new PlaybackControls(requireElement(root, '.playback'), clock);
  observeVisibility(root, (isVisible) => clock.setVisible(isVisible));
  return clock;
}

/**
 * Starts a demo: plays from the first frame, or, when the visitor prefers
 * reduced motion, shows the last frame (the complete result) paused.
 * @param {!FrameClock} clock
 */
export function startDemoPlayback(clock) {
  if (prefersReducedMotion.matches) {
    clock.seek(clock.lastFrameIndex);
  } else {
    clock.play();
  }
}

/**
 * Call after a demo switched scenes: a playing demo starts the new scene from
 * its first frame; a paused one shows the new scene's last frame.
 * @param {!FrameClock} clock
 */
export function showSceneStart(clock) {
  clock.restart();
  if (!clock.isPlaying) clock.seek(clock.lastFrameIndex);
}
