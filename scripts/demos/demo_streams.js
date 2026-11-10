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
 * @fileoverview Bookkeeping for the scene streams that one demo holds.
 *
 * A demo shows one scene at a time but may hold several streams for it (two
 * methods side by side, or a prefetched alternative view). Switching scenes
 * acquires the new streams before releasing the old ones, so a stream that is
 * also held elsewhere (the hero shares the orchid scene with the object
 * motion demo) never restarts its download. Download failures are shown in the
 * demo's 3D panel and cleared once the scene they belong to is gone.
 */

import {acquireSceneStream, releaseSceneStream} from '../data/scene_stream.js';
import {clearPanelNotice, showPanelNotice} from './demo_panel.js';

/**
 * One 3D clip of scenes.json.
 * @typedef {{url: string, bytes: number}}
 */
let StreamClip;

/** Streams held by one demo for its current scene. */
export class DemoStreams {
  /**
   * @param {!HTMLElement} panel Panel that shows download errors.
   */
  constructor(panel) {
    this.panel = panel;
    /** @type {!Map<string, {stream: !Object, unsubscribe: function(): void}>} */
    this.entries = new Map();
    this.isShowingError = false;
  }

  /**
   * Returns the stream of `clip`, acquiring it if this demo does not hold it.
   * @param {!StreamClip} clip
   * @return {!Object} A SceneStream.
   */
  acquire(clip) {
    const existing = this.entries.get(clip.url);
    if (existing) return existing.stream;
    const stream = acquireSceneStream(clip.url, clip.bytes);
    const unsubscribe = stream.observe({onError: (error) => this.showError(error)});
    this.entries.set(clip.url, {stream, unsubscribe});
    return stream;
  }

  /**
   * Holds exactly the streams of `clips` and releases every other one.
   * @param {!Array<!StreamClip>} clips
   * @return {!Array<!Object>} The SceneStreams, in the order of `clips`.
   */
  replaceAll(clips) {
    const previousEntries = this.entries;
    this.entries = new Map();
    if (this.isShowingError) {
      clearPanelNotice(this.panel);
      this.isShowingError = false;
    }
    const streams = clips.map((clip) => {
      const kept = previousEntries.get(clip.url);
      if (!kept) return this.acquire(clip);
      previousEntries.delete(clip.url);
      this.entries.set(clip.url, kept);
      if (kept.stream.error) this.showError(kept.stream.error);
      return kept.stream;
    });
    for (const {stream, unsubscribe} of previousEntries.values()) {
      unsubscribe();
      releaseSceneStream(stream);
    }
    return streams;
  }

  /**
   * @param {!Error} error
   */
  showError(error) {
    this.isShowingError = true;
    showPanelNotice(this.panel,
                    `The 3D data could not be loaded: ${error.message}`);
  }
}
