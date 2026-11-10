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
 * @fileoverview "A single model for both 2D and 3D segmentation".
 *
 * The square video panel stacks the input video and the predicted 2D masks
 * (both play, synced to one clock; a toggle fades the masks layer in or out,
 * so neither video stops presenting frames). The 3D view shows the predicted
 * 3D segmentation: background points plus the current frame's foreground
 * instance meshes.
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
  setVideoClip,
  showSceneStart,
  startDemoPlayback,
  watchVideoErrors,
} from './demo_panel.js';
import {DemoStreams} from './demo_streams.js';

const LAYERS = ['input', 'masks'];
const DEFAULT_LAYER = 'masks';

/**
 * Mounts the segmentation demo.
 * @param {!HTMLElement} root
 * @param {!Object} manifest Parsed data/scenes.json.
 */
export function mount(root, manifest) {
  const scenes = manifest.sections.segmentation;
  const videoPanel = requireElement(root, '[data-role="video-panel"]');
  const viewPanel = requireElement(root, '[data-role="view-panel"]');
  const inputVideo = /** @type {!HTMLVideoElement} */ (
      requireElement(videoPanel, '[data-role="input-video"]'));
  const masksVideo = /** @type {!HTMLVideoElement} */ (
      requireElement(videoPanel, '[data-role="masks-video"]'));
  const layerButtons = requireElements(root, '[data-layer]', LAYERS.length);
  const loadLine = requireElement(viewPanel, '[data-role="load-line"]');
  watchVideoErrors(inputVideo, videoPanel);
  watchVideoErrors(masksVideo, videoPanel);

  /** @param {string} layer */
  const showLayer = (layer) => {
    if (!LAYERS.includes(layer)) throw new Error(`Unknown video layer ${layer}`);
    videoPanel.dataset.visibleLayer = layer;
    setPressedButton(layerButtons, 'layer', layer);
  };
  for (const button of layerButtons) {
    button.addEventListener('click', () => showLayer(button.dataset.layer));
  }
  showLayer(DEFAULT_LAYER);

  const clock = createDemoClock(root, manifest);
  clock.setVideos(inputVideo, [masksVideo]);
  const renderer = createRendererWithFallback(
      /** @type {!HTMLCanvasElement} */ (requireElement(viewPanel, 'canvas')),
      viewPanel, {idleSway: true});
  const streams = renderer ? new DemoStreams(viewPanel) : null;
  let unbindLoadLine = () => {};
  if (renderer) {
    clock.addEventListener(
        'frame', (event) => renderer.setFrame(event.detail.frameIndex));
  }

  /** @param {number} index */
  const selectScene = (index) => {
    const scene = scenes[index];
    setVideoClip(inputVideo, scene.input);
    setVideoClip(masksVideo, scene.masks);
    if (renderer) {
      const [stream] = streams.replaceAll([scene.reconstruction]);
      renderer.setViewportScene(0, stream,
                                scene.reconstruction.accumulation_step,
                                scene.reconstruction.point_scale,
                                scene.reconstruction.view_bounds);
      renderer.orbit.reset();
      unbindLoadLine();
      unbindLoadLine = bindLoadLine(loadLine, [stream]);
    }
    showSceneStart(clock);
  };

  const selector = new SceneSelector(
      requireElement(root, '[data-role="scene-selector"]'), scenes,
      {label: 'Segmentation scene', onSelect: selectScene});
  selector.select(0);
  startDemoPlayback(clock);
}
