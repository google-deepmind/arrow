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
 * @fileoverview "Multiview reconstruction of dynamic objects frozen in time".
 *
 * The 3D view switches between each frame's own point map ("Per frame") and
 * the frozen map, where the object's pixels from every frame are tracked into
 * the middle frame of the clip ("Frozen in time"). The accumulation step has
 * the supplementary viewer's semantics: at frame t the view draws frame t plus
 * every earlier frame whose index is a multiple of the step; 0 draws frame t
 * only. Switching views resets the step to that view's default.
 */

import {SceneSelector} from '../ui/scene_selector.js';
import {
  requireElement,
  requireElements,
  setPressedButton,
} from '../ui/dom_helpers.js';
import {
  bindLoadLine,
  createDemoClock,
  createRendererWithFallback,
  perAnimationFrame,
  setVideoClip,
  showSceneStart,
  startDemoPlayback,
  watchVideoErrors,
} from './demo_panel.js';
import {DemoStreams} from './demo_streams.js';
import {unionViewBounds} from '../webgl/orbit_camera.js';

const MODES = ['frozen', 'per_frame'];

/**
 * @param {number} value Positive integer.
 * @return {string} English ordinal suffix ("st", "nd", "rd" or "th").
 */
function ordinalSuffix(value) {
  const lastTwoDigits = value % 100;
  if (lastTwoDigits >= 11 && lastTwoDigits <= 13) return 'th';
  return {1: 'st', 2: 'nd', 3: 'rd'}[value % 10] || 'th';
}

/**
 * @param {number} step Accumulation step.
 * @return {string} What the step draws, in words.
 */
export function describeAccumulationStep(step) {
  if (step === 0) return 'current frame only';
  if (step === 1) return 'every frame';
  return `every ${step}${ordinalSuffix(step)} frame`;
}

/**
 * Mounts the frozen-in-time demo. The root's `data-default-scene` names the
 * scene shown first; the strip lists it first, then the others in
 * scenes.json order.
 * @param {!HTMLElement} root
 * @param {!Object} manifest Parsed data/scenes.json.
 */
export function mount(root, manifest) {
  const defaultSceneSlug = root.dataset.defaultScene;
  if (!defaultSceneSlug) {
    throw new Error('The frozen-time demo has no data-default-scene');
  }
  const defaultScene = manifest.sections.frozen_time.find(
      (scene) => scene.slug === defaultSceneSlug);
  if (!defaultScene) {
    throw new Error(`scenes.json has no scene "${defaultSceneSlug}"`);
  }
  const scenes = [
    defaultScene,
    ...manifest.sections.frozen_time.filter((scene) => scene !== defaultScene),
  ];
  const defaultSceneIndex = 0;
  const videoPanel = requireElement(root, '[data-role="video-panel"]');
  const viewPanel = requireElement(root, '[data-role="view-panel"]');
  const video = /** @type {!HTMLVideoElement} */ (
      requireElement(videoPanel, 'video'));
  const modeButtons = requireElements(root, '[data-mode]', MODES.length);
  const counter = requireElement(viewPanel, '[data-role="aggregated-count"]');
  const loadLine = requireElement(viewPanel, '[data-role="load-line"]');
  const slider = /** @type {!HTMLInputElement} */ (
      requireElement(root, '[data-role="accumulation"]'));
  const sliderLabel = requireElement(root, '[data-role="accumulation-label"]');
  for (const button of modeButtons) {
    if (!MODES.includes(button.dataset.mode)) {
      throw new Error(`Unknown frozen-time mode ${button.dataset.mode}`);
    }
  }
  watchVideoErrors(video, videoPanel);

  const clock = createDemoClock(root, manifest);
  clock.setVideos(video);
  slider.min = '0';
  slider.max = String(clock.lastFrameIndex);
  slider.step = '1';
  const renderer = createRendererWithFallback(
      /** @type {!HTMLCanvasElement} */ (requireElement(viewPanel, 'canvas')),
      viewPanel, {idleSway: true});
  if (!renderer) {
    for (const button of modeButtons) button.disabled = true;
    slider.disabled = true;
    counter.hidden = true;
  }
  const streams = renderer ? new DemoStreams(viewPanel) : null;
  let sceneIndex = defaultSceneIndex;
  let mode = MODES[0];
  let unbindLoadLine = () => {};
  let stopObservingStream = () => {};

  const updateCounter = perAnimationFrame(() => {
    const {drawnFrames} = renderer.viewportStatus(0);
    counter.textContent =
        `frames aggregated ${drawnFrames} / ${clock.frameCount}`;
  });

  /** @param {number} step */
  const setAccumulationStep = (step) => {
    const description = describeAccumulationStep(step);
    slider.value = String(step);
    slider.setAttribute('aria-valuetext', description);
    sliderLabel.textContent = description;
    renderer.setAccumulationStep(0, step);
    updateCounter();
  };

  const showStream = () => {
    const clip = scenes[sceneIndex][mode];
    const stream = streams.acquire(clip);
    // Frozen and per-frame views share one framing so switching does not jump.
    const scene = scenes[sceneIndex];
    renderer.setViewportScene(
        0, stream, clip.accumulation_step, clip.point_scale,
        unionViewBounds(scene.frozen.view_bounds, scene.per_frame.view_bounds));
    setPressedButton(modeButtons, 'mode', mode);
    setAccumulationStep(clip.accumulation_step);
    unbindLoadLine();
    unbindLoadLine = bindLoadLine(loadLine, [stream]);
    stopObservingStream();
    stopObservingStream =
        stream.observe({onHeader: updateCounter, onFrame: updateCounter});
  };

  if (renderer) {
    clock.addEventListener('frame', (event) => {
      renderer.setFrame(event.detail.frameIndex);
      updateCounter();
    });
    slider.addEventListener(
        'input', () => setAccumulationStep(Number(slider.value)));
    for (const button of modeButtons) {
      button.addEventListener('click', () => {
        if (button.dataset.mode === mode) return;
        mode = button.dataset.mode;
        showStream();
      });
      // Start downloading the other view as soon as the visitor reaches for it.
      const prefetch = () => streams.acquire(scenes[sceneIndex][button.dataset.mode]);
      button.addEventListener('pointerenter', prefetch);
      button.addEventListener('focus', prefetch);
    }
  }

  /** @param {number} index */
  const selectScene = (index) => {
    sceneIndex = index;
    const scene = scenes[index];
    setVideoClip(video, scene.masks);
    if (renderer) {
      streams.replaceAll([scene[mode]]);
      showStream();
      renderer.orbit.reset();
    }
    showSceneStart(clock);
  };

  const selector = new SceneSelector(
      requireElement(root, '[data-role="scene-selector"]'), scenes,
      {label: 'Frozen-in-time scene', onSelect: selectScene});
  selector.select(defaultSceneIndex);
  startDemoPlayback(clock);
}
