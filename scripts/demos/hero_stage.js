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
 * @fileoverview The hero stage: a frozen-in-time scene's input video next to
 * its 4D reconstruction. The stage's `data-scene` names the scene (a
 * frozen_time slug in scenes.json with `fit_points` and `frame_centres`).
 *
 * One canvas holds two viewports that share an orbit: each frame's own point
 * map ("per frame") and the subject's points from every frame, tracked into
 * the middle frame of the clip ("frozen in time"). They sit side by side on a
 * wide stage and stacked on a tall one, where each view sits below a band
 * for its label. Both use the same zoom, fitted to the outline of the frozen
 * subject, so the two are shown at the same scale. The frozen view orbits the
 * centre of its bounding box; the per-frame view orbits each frame's own
 * (smoothed) centre, so it follows the body through the clip.
 *
 * The page first shows a poster that this same renderer drew at the last
 * frame. The frozen stream loads first, then the per-frame stream. Once both
 * views have drawn every frame due, the live canvas replaces the poster,
 * holds the complete subject for a moment and starts playing: as the video
 * advances, the frozen view accumulates the points of every frame seen so far
 * and the occluded body completes itself.
 *
 * `?poster-capture` draws the poster frame without overlays or motion and
 * sets `data-ready` on the stage once it is on screen, for regenerating
 * media/figures/hero_poster_orchid.webp.
 */

import {offsetsFromBoundsCentre} from '../webgl/orbit_camera.js';
import {prefersReducedMotion, requireElement} from '../ui/dom_helpers.js';
import {
  bindLoadLine,
  createDemoClock,
  createRendererWithFallback,
  perAnimationFrame,
  watchVideoErrors,
} from './demo_panel.js';
import {DemoStreams} from './demo_streams.js';

/** The complete subject stays on screen a little longer at each loop end. */
const LOOP_PAUSE_MILLISECONDS = 2500;
/** How long the complete subject is held before the first playback. */
const FIRST_HOLD_MILLISECONDS = 2500;
const PER_FRAME_VIEWPORT = 0;
const FROZEN_VIEWPORT = 1;
const VIEWPORT_COUNT = 2;
/**
 * Stacked views keep this band free above each view for its label (CSS:
 * `.stage-toolbar-*` on mobile): the body fills the view's height there.
 */
const STACKED_LABEL_BAND_PIXELS = 32;
/**
 * The camera fits the frozen subject's outline scaled by this factor about
 * the box centre, i.e. it sits about this much further away than the tight
 * fit, so close-up reconstruction flaws are less prominent.
 */
const HERO_ZOOM_OUT = 2.5;

/**
 * @param {!Array<!Object>} scenes
 * @param {string} slug
 * @return {!Object}
 */
function findScene(scenes, slug) {
  const scene = scenes.find((candidate) => candidate.slug === slug);
  if (!scene) throw new Error(`scenes.json has no scene "${slug}"`);
  return scene;
}

/**
 * Two equal viewports: side by side (per frame left) when the stage is at
 * least as wide as it is tall, otherwise stacked (per frame on top), each
 * below a label band.
 * @param {number} width
 * @param {number} height
 * @return {!Array<{x: number, y: number, width: number, height: number}>}
 */
function splitLayout(width, height) {
  if (width >= height) {
    const half = Math.round(width / 2);
    return [
      {x: 0, y: 0, width: half, height},
      {x: half, y: 0, width: width - half, height},
    ];
  }
  const half = Math.round(height / 2);
  const band = STACKED_LABEL_BAND_PIXELS;
  return [
    {x: 0, y: band, width, height: half - band},
    {x: 0, y: half + band, width, height: height - half - band},
  ];
}

/**
 * Mounts the hero stage.
 * @param {!HTMLElement} root The `.stage` element.
 * @param {!Object} manifest Parsed data/scenes.json.
 */
export function mount(root, manifest) {
  const sceneSlug = root.dataset.scene;
  if (!sceneSlug) throw new Error('The hero stage has no data-scene');
  const scene = findScene(manifest.sections.frozen_time, sceneSlug);
  if (!scene.frozen.fit_points) {
    throw new Error(`Hero scene "${sceneSlug}" has no frozen.fit_points`);
  }
  if (!scene.per_frame.frame_centres) {
    throw new Error(
        `Hero scene "${sceneSlug}" has no per_frame.frame_centres`);
  }
  const isPosterCapture =
      new URLSearchParams(window.location.search).has('poster-capture');
  const view = requireElement(root, '.stage-view');
  const canvas = /** @type {!HTMLCanvasElement} */ (
      requireElement(view, '.stage-canvas'));
  const poster = requireElement(view, '.stage-poster');
  const counter = requireElement(view, '[data-role="aggregated-count"]');
  const loadLine = requireElement(view, '[data-role="load-line"]');
  const video = /** @type {!HTMLVideoElement} */ (
      requireElement(root, '[data-role="input-video"]'));
  if (isPosterCapture) {
    document.documentElement.classList.add('is-poster-capture');
  }

  const clock = createDemoClock(
      root, manifest, {loopPauseMilliseconds: LOOP_PAUSE_MILLISECONDS});
  clock.setVideos(video);
  watchVideoErrors(video, requireElement(root, '.stage-input'));
  clock.seek(clock.lastFrameIndex);

  const renderer = createRendererWithFallback(
      canvas, view,
      {viewportCount: VIEWPORT_COUNT, layout: splitLayout,
       idleSway: !isPosterCapture});
  if (!renderer) {
    counter.hidden = true;
    if (!prefersReducedMotion.matches) clock.play();
    return;
  }

  // Playback the visitor started themselves is never overridden.
  let visitorTookControl = false;
  const playback = requireElement(root, '.playback');
  playback.addEventListener('click', () => { visitorTookControl = true; });
  playback.addEventListener('input', () => { visitorTookControl = true; });

  // The poster shows both complete views at the last frame, so the counter
  // keeps its markup value ("48 / 48") until the live canvas replaces it.
  const updateStatus = perAnimationFrame(() => {
    if (!poster.classList.contains('is-hidden')) {
      for (let index = 0; index < VIEWPORT_COUNT; index++) {
        const {drawnFrames, dueFrames} = renderer.viewportStatus(index);
        if (dueFrames === 0 || drawnFrames < dueFrames) return;
      }
      poster.classList.add('is-hidden');
    }
    const {drawnFrames} = renderer.viewportStatus(FROZEN_VIEWPORT);
    counter.textContent =
        `frames aggregated ${drawnFrames} / ${clock.frameCount}`;
  });

  // Same offsets and same viewport size give both views the same distance.
  const fitOffsets = offsetsFromBoundsCentre(
      scene.frozen.fit_points, scene.frozen.view_bounds)
      .map((offset) => offset.map((value) => value * HERO_ZOOM_OUT));
  const streams = new DemoStreams(view);

  /**
   * @param {number} viewportIndex
   * @param {!Object} clip A scenes.json viewer entry.
   * @param {?Array<!Array<number>>} frameTargets Per-frame orbit centres.
   * @return {!Object} The clip's stream.
   */
  const showClip = (viewportIndex, clip, frameTargets) => {
    const stream = streams.acquire(clip);
    renderer.setViewportScene(viewportIndex, stream, clip.accumulation_step,
                              clip.point_scale, clip.view_bounds, fitOffsets,
                              frameTargets);
    stream.observe({onHeader: updateStatus, onFrame: updateStatus});
    return stream;
  };

  clock.addEventListener('frame', (event) => {
    renderer.setFrame(event.detail.frameIndex);
    updateStatus();
  });
  renderer.setFrame(clock.frameIndex);

  const frozenStream = showClip(FROZEN_VIEWPORT, scene.frozen, null);
  let unbindLoadLine = bindLoadLine(loadLine, [frozenStream]);
  updateStatus();

  /** Runs once both streams have arrived completely. */
  const onBothLoaded = () => {
    if (isPosterCapture) {
      // One frame to draw, one more to be sure it was presented.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        root.dataset.ready = 'true';
      }));
      return;
    }
    if (visitorTookControl || prefersReducedMotion.matches) return;
    clock.holdThenPlay(clock.lastFrameIndex, FIRST_HOLD_MILLISECONDS);
  };

  let frozenLoadHandled = false;
  frozenStream.observe({
    onDone: () => {
      if (frozenLoadHandled) return;
      frozenLoadHandled = true;
      // Loaded second so the frozen view (the paper's point) arrives first.
      const perFrameStream = showClip(PER_FRAME_VIEWPORT, scene.per_frame,
                                      scene.per_frame.frame_centres);
      unbindLoadLine();
      unbindLoadLine = bindLoadLine(loadLine, [frozenStream, perFrameStream]);
      let perFrameLoadHandled = false;
      perFrameStream.observe({
        onDone: () => {
          if (perFrameLoadHandled) return;
          perFrameLoadHandled = true;
          onBothLoaded();
        },
      });
    },
  });
}
