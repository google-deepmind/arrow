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
 * @fileoverview Main-thread handle for one streamed 3D scene.
 *
 * Each SceneStream owns a decoder worker that downloads and decodes one 4RW1
 * container. Decoded frames stay in memory so several viewers (for example
 * the hero and the object motion demo, which share the orchid scene) can
 * upload them to their own WebGL contexts. Streams are reference counted:
 * releasing the last reference stops the download and frees the frames.
 */

const DECODER_WORKER_URL = new URL('./scene_decoder_worker.js', import.meta.url);

/**
 * @typedef {{
 *   points: {positions: !Uint16Array, colors: !Uint8Array},
 *   mesh: ?{positions: !Uint16Array, colors: !Uint8Array,
 *           normals: !Int8Array, triangles: !Uint16Array},
 * }}
 */
export let DecodedFrame;

/**
 * @typedef {{
 *   onHeader: (function(!Object): void|undefined),
 *   onFrame: (function(number, !DecodedFrame): void|undefined),
 *   onProgress: (function(number): void|undefined),
 *   onDone: (function(): void|undefined),
 *   onError: (function(!Error): void|undefined),
 * }}
 */
export let SceneStreamObserver;

/** One streamed scene container. */
export class SceneStream {
  /**
   * @param {string} url Absolute URL of the container.
   * @param {number} expectedTransferBytes File size from scenes.json.
   */
  constructor(url, expectedTransferBytes) {
    if (!(expectedTransferBytes > 0)) {
      throw new Error(`Invalid expected size ${expectedTransferBytes} for ${url}`);
    }
    this.url = url;
    this.expectedTransferBytes = expectedTransferBytes;
    /** @type {?Object} */
    this.header = null;
    /** @type {!Array<!DecodedFrame|undefined>} */
    this.frames = [];
    this.decodedFrameCount = 0;
    this.transferredBytes = 0;
    this.isComplete = false;
    /** @type {?Error} */
    this.error = null;
    /** @type {!Set<!SceneStreamObserver>} */
    this.observers = new Set();
    /** @type {?Worker} */
    this.worker = null;
  }

  /**
   * Fraction of the compressed file received so far, in [0, 1].
   * @return {number}
   */
  get progress() {
    return this.isComplete ?
        1 :
        Math.min(1, this.transferredBytes / this.expectedTransferBytes);
  }

  /** Starts the decoder worker. */
  start() {
    if (this.worker) throw new Error(`Stream already started: ${this.url}`);
    this.worker = new Worker(DECODER_WORKER_URL, {type: 'module'});
    this.worker.addEventListener('message',
                                 (event) => this.handleMessage(event.data));
    this.worker.addEventListener('error', (event) => {
      this.fail(new Error(`Decoder worker failed for ${this.url}: ` +
                          `${event.message || 'module failed to load'}`));
    });
    this.worker.addEventListener('messageerror', () => {
      this.fail(new Error(`Undecodable worker message for ${this.url}`));
    });
    this.worker.postMessage({url: this.url});
  }

  /**
   * @param {!Object} message
   */
  handleMessage(message) {
    if (this.error) return;
    switch (message.type) {
      case 'header':
        this.header = message.header;
        this.frames = new Array(message.header.frame_count);
        this.transferredBytes = message.transferredBytes;
        this.notify((observer) => observer.onHeader?.(this.header));
        break;
      case 'frame': {
        const frame = {points: message.points, mesh: message.mesh};
        if (this.frames[message.frameIndex]) {
          throw new Error(`Duplicate frame ${message.frameIndex} in ${this.url}`);
        }
        this.frames[message.frameIndex] = frame;
        this.decodedFrameCount += 1;
        this.transferredBytes = message.transferredBytes;
        this.notify((observer) => {
          observer.onFrame?.(message.frameIndex, frame);
          observer.onProgress?.(this.progress);
        });
        break;
      }
      case 'done':
        if (this.decodedFrameCount !== this.header.frame_count) {
          this.fail(new Error(`${this.url}: done after ` +
                              `${this.decodedFrameCount} frames`));
          return;
        }
        this.transferredBytes = message.transferredBytes;
        this.isComplete = true;
        this.terminateWorker();
        this.notify((observer) => {
          observer.onProgress?.(1);
          observer.onDone?.();
        });
        break;
      case 'error':
        this.fail(new Error(message.message));
        break;
      default:
        this.fail(new Error(`Unknown worker message type ${message.type}`));
    }
  }

  /**
   * Records a fatal error, stops the worker and tells every observer.
   * @param {!Error} error
   */
  fail(error) {
    if (this.error) return;
    this.error = error;
    this.terminateWorker();
    console.error(error);
    this.notify((observer) => observer.onError?.(error));
  }

  /**
   * @param {function(!SceneStreamObserver): void} callback
   */
  notify(callback) {
    for (const observer of [...this.observers]) callback(observer);
  }

  /**
   * Replays the current state to `observer`, then keeps it informed.
   * @param {!SceneStreamObserver} observer
   * @return {function(): void} Unsubscribes the observer.
   */
  observe(observer) {
    this.observers.add(observer);
    if (this.header) {
      observer.onHeader?.(this.header);
      this.frames.forEach((frame, frameIndex) => {
        if (frame) observer.onFrame?.(frameIndex, frame);
      });
    }
    observer.onProgress?.(this.progress);
    if (this.isComplete) observer.onDone?.();
    if (this.error) observer.onError?.(this.error);
    return () => this.observers.delete(observer);
  }

  /** Stops the worker if it is still running. */
  terminateWorker() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}

/** @type {!Map<string, {stream: !SceneStream, references: number}>} */
const streamRegistry = new Map();

/**
 * Returns the shared stream for `url`, starting it on first use.
 * @param {string} url URL relative to the document (or absolute).
 * @param {number} expectedTransferBytes File size from scenes.json.
 * @return {!SceneStream}
 */
export function acquireSceneStream(url, expectedTransferBytes) {
  const absoluteUrl = new URL(url, document.baseURI).href;
  let entry = streamRegistry.get(absoluteUrl);
  if (!entry) {
    entry = {
      stream: new SceneStream(absoluteUrl, expectedTransferBytes),
      references: 0,
    };
    streamRegistry.set(absoluteUrl, entry);
    entry.stream.start();
  }
  entry.references += 1;
  return entry.stream;
}

/**
 * Drops one reference; the last release stops the download and frees memory.
 * @param {!SceneStream} stream
 */
export function releaseSceneStream(stream) {
  const entry = streamRegistry.get(stream.url);
  if (!entry || entry.stream !== stream || entry.references <= 0) {
    throw new Error(`Releasing a stream that is not held: ${stream.url}`);
  }
  entry.references -= 1;
  if (entry.references === 0) {
    stream.terminateWorker();
    stream.observers.clear();
    streamRegistry.delete(stream.url);
  }
}
