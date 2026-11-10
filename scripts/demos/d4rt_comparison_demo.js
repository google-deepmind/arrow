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
 * @fileoverview "Why objects": D4RT next to 4RROW on the same videos.
 *
 * The left column shows both methods' segmentation videos; the right column
 * is one canvas with two stacked viewports that share an orbit. Each viewport
 * shows that method's segmented points tracked into the middle frame and
 * accumulated over the frames seen so far, so background leakage, merged
 * objects and missing static parts build up as the clip plays.
 */

import {SceneSelector} from '../ui/scene_selector.js';
import {requireElement} from '../ui/dom_helpers.js';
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

const D4RT_VIEWPORT = 0;
const OURS_VIEWPORT = 1;

/**
 * Two viewports stacked vertically, D4RT on top, whatever the aspect ratio:
 * each sits next to (desktop) or below (mobile) its method's video.
 * @param {number} width
 * @param {number} height
 * @return {!Array<{x: number, y: number, width: number, height: number}>}
 */
function stackedLayout(width, height) {
  const half = Math.round(height / 2);
  return [
    {x: 0, y: 0, width, height: half},
    {x: 0, y: half, width, height: height - half},
  ];
}

/**
 * Mounts the comparison demo.
 * @param {!HTMLElement} root
 * @param {!Object} manifest Parsed data/scenes.json.
 */
export function mount(root, manifest) {
  const scenes = manifest.sections.d4rt_comparison;
  const viewPanel = requireElement(root, '[data-role="view-panel"]');
  const canvas = /** @type {!HTMLCanvasElement} */ (
      requireElement(viewPanel, 'canvas'));
  const loadLine = requireElement(viewPanel, '[data-role="load-line"]');
  const oursVideo = /** @type {!HTMLVideoElement} */ (
      requireElement(root, '[data-role="ours-video"]'));
  const d4rtVideo = /** @type {!HTMLVideoElement} */ (
      requireElement(root, '[data-role="d4rt-video"]'));
  watchVideoErrors(oursVideo, requireElement(root, '[data-role="ours-panel"]'));
  watchVideoErrors(d4rtVideo, requireElement(root, '[data-role="d4rt-panel"]'));

  const clock = createDemoClock(root, manifest);
  clock.setVideos(oursVideo, [d4rtVideo]);
  const renderer = createRendererWithFallback(
      canvas, viewPanel,
      {viewportCount: 2, layout: stackedLayout, idleSway: true});
  const streams = renderer ? new DemoStreams(viewPanel) : null;
  let unbindLoadLine = () => {};
  if (renderer) {
    clock.addEventListener(
        'frame', (event) => renderer.setFrame(event.detail.frameIndex));
  }

  /** @param {number} index */
  const selectScene = (index) => {
    const scene = scenes[index];
    setVideoClip(oursVideo, scene.ours_masks);
    setVideoClip(d4rtVideo, scene.d4rt_masks);
    if (renderer) {
      const [d4rtStream, oursStream] = streams.replaceAll(
          [scene.d4rt_reconstruction, scene.ours_reconstruction]);
      // Both methods share one framing so their reconstructions compare 1:1.
      // The framing comes from 4RROW's points only: D4RT's leaked background
      // (sky, long ground strips) would inflate the box and shrink the
      // subject to a few pixels. Leakage near the subject stays in view.
      const sharedBounds = scene.ours_reconstruction.view_bounds;
      renderer.setViewportScene(D4RT_VIEWPORT, d4rtStream,
                                scene.d4rt_reconstruction.accumulation_step,
                                scene.d4rt_reconstruction.point_scale,
                                sharedBounds);
      renderer.setViewportScene(OURS_VIEWPORT, oursStream,
                                scene.ours_reconstruction.accumulation_step,
                                scene.ours_reconstruction.point_scale,
                                sharedBounds);
      renderer.orbit.reset();
      unbindLoadLine();
      unbindLoadLine = bindLoadLine(loadLine, [d4rtStream, oursStream]);
    }
    showSceneStart(clock);
  };

  const selector = new SceneSelector(
      requireElement(root, '[data-role="scene-selector"]'), scenes,
      {label: 'Comparison scene', onSelect: selectScene});
  selector.select(0);
  startDemoPlayback(clock);
}
