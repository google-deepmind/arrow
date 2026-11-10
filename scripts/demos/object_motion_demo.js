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
 * @fileoverview "See how each object in the scene moves in 3D": port of the
 * supplementary section 2 player.
 *
 * The left canvas shows the video frame with the predicted instance masks.
 * The right canvas shows, for the object or background under the pointer (or
 * picked with a swatch), its 3D point map and point tracks at that frame.
 * Both come from sprite sheets pre-rendered for the supplementary material
 * (one tile per frame, 8 tiles per row), so this demo draws frame-locked 2D
 * images rather than a live 3D view. As in the original, masks are drawn at
 * 20 % opacity and the active object at 80 %, an active background is
 * darkened by 30 %, and the clock only advances once the tiles it needs are
 * decoded.
 */

import {fetchDecodedBytes} from '../data/response_decoding.js';
import {requireElement} from '../ui/dom_helpers.js';
import {SceneSelector} from '../ui/scene_selector.js';
import {
  clearPanelNotice,
  createDemoClock,
  perAnimationFrame,
  showPanelNotice,
  showSceneStart,
  startDemoPlayback,
} from './demo_panel.js';

const BACKGROUND_TARGET = 'background';
const ACTIVE_OBJECT_ALPHA = 204;
const INACTIVE_OBJECT_ALPHA = 51;
const ACTIVE_BACKGROUND_ALPHA = 77;
/** A decoded point-map sheet holds 4480 × 3360 RGBA pixels (~60 MB). */
const MAXIMUM_RESIDENT_POINT_MAPS = 2;
/** A masks file that the host already decompressed starts with '{'. */
export const MASKS_PLAIN_SIGNATURE = [0x7b];
const PANEL_BACKGROUND = '#ffffff';

/**
 * A target is an object id, the background, or nothing.
 * @typedef {number|string|null}
 */
let Target;

/**
 * @param {string} url
 * @return {!Promise<!Blob>}
 */
async function fetchBlob(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`);
  }
  return response.blob();
}

/**
 * Throws (and frees the bitmap) unless it has the expected size.
 * @param {!ImageBitmap} bitmap
 * @param {{width: number, height: number}} expected
 * @param {string} url
 */
function assertSheetSize(bitmap, expected, url) {
  if (bitmap.width === expected.width && bitmap.height === expected.height) {
    return;
  }
  const actual = `${bitmap.width}×${bitmap.height}`;
  bitmap.close();
  throw new Error(`${url} is ${actual}, expected ` +
                  `${expected.width}×${expected.height}`);
}

/**
 * Expands the run-length-encoded masks of scenes.json into one label image
 * (row-major, 0 = background) per frame, validating everything.
 * @param {!Object} masks Parsed masks.json.
 * @param {!Object} scene
 * @param {number} frameCount
 * @return {!Array<!Uint8Array>}
 */
export function decodeMaskFrames(masks, scene, frameCount) {
  const size = scene.rgb_tile_size;
  if (masks.frame_count !== frameCount || masks.width !== size ||
      masks.height !== size) {
    throw new Error(`${scene.masks}: ${masks.frame_count} frames of ` +
                    `${masks.width}×${masks.height}, expected ${frameCount} ` +
                    `of ${size}×${size}`);
  }
  const sceneObjectIds = scene.objects.map((object) => object.id).sort();
  const maskObjectIds = [...masks.object_ids].sort();
  if (sceneObjectIds.join() !== maskObjectIds.join()) {
    throw new Error(`${scene.masks}: object ids ${maskObjectIds} do not ` +
                    `match scenes.json ${sceneObjectIds}`);
  }
  const allowedLabels = new Uint8Array(256);
  allowedLabels[0] = 1;
  for (const id of sceneObjectIds) allowedLabels[id] = 1;
  if (masks.run_length_encoding.length !== frameCount) {
    throw new Error(`${scene.masks}: ${masks.run_length_encoding.length} ` +
                    `encoded frames, expected ${frameCount}`);
  }
  const pixelCount = size * size;
  return masks.run_length_encoding.map((runs, frameIndex) => {
    if (runs.length % 2 !== 0) {
      throw new Error(`${scene.masks}: frame ${frameIndex} has an odd run list`);
    }
    const labels = new Uint8Array(pixelCount);
    let offset = 0;
    for (let index = 0; index < runs.length; index += 2) {
      const label = runs[index];
      const length = runs[index + 1];
      if (!Number.isInteger(label) || label < 0 || label > 255 ||
          !allowedLabels[label]) {
        throw new Error(`${scene.masks}: frame ${frameIndex} has unknown ` +
                        `label ${label}`);
      }
      if (!Number.isInteger(length) || length < 1 ||
          offset + length > pixelCount) {
        throw new Error(`${scene.masks}: frame ${frameIndex} has invalid ` +
                        `run length ${length} at pixel ${offset}`);
      }
      if (label !== 0) labels.fill(label, offset, offset + length);
      offset += length;
    }
    if (offset !== pixelCount) {
      throw new Error(`${scene.masks}: frame ${frameIndex} covers ${offset} ` +
                      `of ${pixelCount} pixels`);
    }
    return labels;
  });
}

/**
 * @param {!Array<{id: number, color: !Array<number>}>} objects
 * @return {!Uint8Array} RGB triplets indexed by object id.
 */
export function buildColorTable(objects) {
  const table = new Uint8Array(256 * 3);
  for (const {id, color} of objects) {
    if (!Number.isInteger(id) || id < 1 || id > 255) {
      throw new Error(`Invalid object id ${id}`);
    }
    if (color.length !== 3 ||
        !color.every((value) => Number.isInteger(value) && value >= 0 &&
                         value <= 255)) {
      throw new Error(`Invalid color ${color} for object ${id}`);
    }
    table.set(color, id * 3);
  }
  return table;
}

/**
 * Writes the mask overlay of one frame, as in the supplementary player.
 * @param {!Uint8ClampedArray} pixels RGBA output.
 * @param {!Uint8Array} labels
 * @param {!Uint8Array} colorTable
 * @param {number} activeObjectId -1 when no object is active.
 * @param {boolean} isBackgroundActive
 */
export function paintMask(pixels, labels, colorTable, activeObjectId,
                   isBackgroundActive) {
  const backgroundAlpha = isBackgroundActive ? ACTIVE_BACKGROUND_ALPHA : 0;
  for (let index = 0, offset = 0; index < labels.length; index++, offset += 4) {
    const label = labels[index];
    if (label === 0) {
      pixels[offset] = 0;
      pixels[offset + 1] = 0;
      pixels[offset + 2] = 0;
      pixels[offset + 3] = backgroundAlpha;
    } else {
      const colorOffset = label * 3;
      pixels[offset] = colorTable[colorOffset];
      pixels[offset + 1] = colorTable[colorOffset + 1];
      pixels[offset + 2] = colorTable[colorOffset + 2];
      pixels[offset + 3] =
          label === activeObjectId ? ACTIVE_OBJECT_ALPHA : INACTIVE_OBJECT_ALPHA;
    }
  }
}

/**
 * @param {!HTMLCanvasElement} canvas
 * @param {number} size
 */
function setSquareCanvasSize(canvas, size) {
  if (canvas.width !== size) canvas.width = size;
  if (canvas.height !== size) canvas.height = size;
}

/** Downloads and decodes the sprite sheets and masks of one scene. */
class SceneAssets {
  /**
   * @param {!Object} scene Entry of the `object_motion` section.
   * @param {number} frameCount
   * @param {function(): void} onChange Called when an asset becomes usable.
   * @param {function(!Error): void} onError Shows the failure; must rethrow.
   */
  constructor(scene, frameCount, onChange, onError) {
    this.scene = scene;
    this.frameCount = frameCount;
    this.onChange = onChange;
    this.onError = onError;
    this.isDisposed = false;
    const rows = Math.ceil(frameCount / scene.sprite_columns);
    this.rgbSheetSize = {
      width: scene.sprite_columns * scene.rgb_tile_size,
      height: rows * scene.rgb_tile_size,
    };
    this.pointMapSheetSize = {
      width: scene.sprite_columns * scene.point_map_tile_size,
      height: rows * scene.point_map_tile_size,
    };
    /** @type {?ImageBitmap} */
    this.rgbSheet = null;
    /** @type {?Array<!Uint8Array>} */
    this.maskFrames = null;
    /** @type {!Map<string, !Promise<!Blob>>} */
    this.pointMapBlobs = new Map();
    /**
     * Decoded point-map sheets, least recently used first.
     * @type {!Map<string, !ImageBitmap>}
     */
    this.pointMapSheets = new Map();
    /** @type {!Set<string>} */
    this.pendingDecodes = new Set();
    this.report(this.loadRgbSheet());
    this.report(this.loadMasks());
  }

  /** @return {boolean} Whether video frames and masks can be drawn. */
  get isBaseReady() {
    return this.rgbSheet !== null && this.maskFrames !== null;
  }

  /**
   * Routes a failed load to `onError` (which shows it and rethrows).
   * @param {!Promise} promise
   */
  report(promise) {
    promise.catch((error) => {
      if (this.isDisposed) throw error;
      this.onError(error);
    });
  }

  /** Loads the video sprite sheet, then prefetches every point map. */
  async loadRgbSheet() {
    const url = this.scene.rgb_sprite;
    const bitmap = await createImageBitmap(await fetchBlob(url));
    if (this.isDisposed) {
      bitmap.close();
      return;
    }
    assertSheetSize(bitmap, this.rgbSheetSize, url);
    this.rgbSheet = bitmap;
    this.onChange();
    for (const key of Object.keys(this.scene.point_map_sprites)) {
      this.report(this.pointMapBlob(key));
    }
  }

  /** Loads and expands the masks. */
  async loadMasks() {
    const bytes =
        await fetchDecodedBytes(this.scene.masks, MASKS_PLAIN_SIGNATURE);
    const frames = decodeMaskFrames(JSON.parse(new TextDecoder().decode(bytes)),
                                    this.scene, this.frameCount);
    if (this.isDisposed) return;
    this.maskFrames = frames;
    this.onChange();
  }

  /**
   * @param {string} key 'background' or an object id.
   * @return {!Promise<!Blob>} The compressed point-map sheet.
   */
  pointMapBlob(key) {
    let blob = this.pointMapBlobs.get(key);
    if (!blob) {
      const url = this.scene.point_map_sprites[key];
      if (!url) {
        throw new Error(`${this.scene.slug} has no point map for target ${key}`);
      }
      blob = fetchBlob(url);
      this.pointMapBlobs.set(key, blob);
    }
    return blob;
  }

  /**
   * Returns the decoded point-map sheet of a target, or null while it is
   * being decoded (starting the decode if needed).
   * @param {string} key 'background' or an object id.
   * @return {?ImageBitmap}
   */
  pointMapSheet(key) {
    const sheet = this.pointMapSheets.get(key);
    if (sheet) {
      this.pointMapSheets.delete(key);
      this.pointMapSheets.set(key, sheet);
      return sheet;
    }
    if (!this.pendingDecodes.has(key)) {
      this.pendingDecodes.add(key);
      this.report(this.decodePointMap(key));
    }
    return null;
  }

  /**
   * Decodes one point-map sheet and evicts the least recently used ones.
   * @param {string} key
   */
  async decodePointMap(key) {
    const url = this.scene.point_map_sprites[key];
    const bitmap = await createImageBitmap(await this.pointMapBlob(key));
    this.pendingDecodes.delete(key);
    if (this.isDisposed) {
      bitmap.close();
      return;
    }
    assertSheetSize(bitmap, this.pointMapSheetSize, url);
    this.pointMapSheets.set(key, bitmap);
    while (this.pointMapSheets.size > MAXIMUM_RESIDENT_POINT_MAPS) {
      const [oldestKey, oldestSheet] = this.pointMapSheets.entries().next().value;
      oldestSheet.close();
      this.pointMapSheets.delete(oldestKey);
    }
    this.onChange();
  }

  /** Frees every decoded image; late results are discarded on arrival. */
  dispose() {
    this.isDisposed = true;
    this.rgbSheet?.close();
    this.rgbSheet = null;
    for (const sheet of this.pointMapSheets.values()) sheet.close();
    this.pointMapSheets.clear();
    this.pointMapBlobs.clear();
    this.maskFrames = null;
  }
}

/**
 * @param {string} text Visible text.
 * @param {string} label Accessible name.
 * @param {?string} color CSS color of the chip; null for the background.
 * @return {!HTMLButtonElement}
 */
function createSwatch(text, label, color) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'swatch';
  button.setAttribute('aria-pressed', 'false');
  if (text !== label) button.setAttribute('aria-label', label);
  const chip = document.createElement('span');
  chip.className = color ? 'swatch-color' : 'swatch-color swatch-background';
  if (color) chip.style.backgroundColor = color;
  const caption = document.createElement('span');
  caption.textContent = text;
  button.append(chip, caption);
  return button;
}

/**
 * Mounts the object motion demo.
 * @param {!HTMLElement} root
 * @param {!Object} manifest Parsed data/scenes.json.
 */
export function mount(root, manifest) {
  const scenes = manifest.sections.object_motion;
  const videoPanel = requireElement(root, '[data-role="video-panel"]');
  const pointsPanel = requireElement(root, '[data-role="points-panel"]');
  const videoCanvas = /** @type {!HTMLCanvasElement} */ (
      requireElement(videoPanel, 'canvas'));
  const pointsCanvas = /** @type {!HTMLCanvasElement} */ (
      requireElement(pointsPanel, 'canvas'));
  const loadingStatus = requireElement(videoPanel, '[data-role="loading"]');
  const prompt = requireElement(pointsPanel, '[data-role="prompt"]');
  const swatchContainer = requireElement(root, '[data-role="swatches"]');
  const maskCanvas = document.createElement('canvas');
  const videoContext = videoCanvas.getContext('2d');
  const pointsContext = pointsCanvas.getContext('2d');
  const maskContext = maskCanvas.getContext('2d');
  if (!videoContext || !pointsContext || !maskContext) {
    throw new Error('This browser cannot create 2D canvases');
  }

  /** @type {?Object} */
  let scene = null;
  /** @type {?SceneAssets} */
  let assets = null;
  let colorTable = new Uint8Array(256 * 3);
  /** @type {?ImageData} */
  let maskImage = null;
  /** @type {?Target} */
  let selectedTarget = null;
  /** @type {?Target} */
  let hoveredTarget = null;
  let isPointerInside = false;
  let pointerPixel = {x: 0, y: 0};
  /** @type {!Map<string, !HTMLButtonElement>} */
  let swatches = new Map();

  /** @return {?Target} The pointer's target while hovering, else the pick. */
  const effectiveTarget = () => (isPointerInside ? hoveredTarget : selectedTarget);
  /**
   * @param {number|string} target
   * @return {string}
   */
  const targetKey = (target) => String(target);

  const isFrameReady = () => {
    if (!assets || !assets.isBaseReady) return false;
    const target = effectiveTarget();
    return target === null || assets.pointMapSheet(targetKey(target)) !== null;
  };
  const clock = createDemoClock(root, manifest, {isFrameReady});

  const render = () => {
    if (!assets || !assets.isBaseReady) return;
    const frameIndex = clock.frameIndex;
    const column = frameIndex % scene.sprite_columns;
    const row = Math.floor(frameIndex / scene.sprite_columns);
    const target = effectiveTarget();
    paintMask(maskImage.data, assets.maskFrames[frameIndex], colorTable,
              typeof target === 'number' ? target : -1,
              target === BACKGROUND_TARGET);
    maskContext.putImageData(maskImage, 0, 0);
    const rgbTile = scene.rgb_tile_size;
    videoContext.drawImage(assets.rgbSheet, column * rgbTile, row * rgbTile,
                           rgbTile, rgbTile, 0, 0, rgbTile, rgbTile);
    videoContext.drawImage(maskCanvas, 0, 0);

    prompt.hidden = target !== null;
    if (target === null) {
      pointsContext.fillStyle = PANEL_BACKGROUND;
      pointsContext.fillRect(0, 0, pointsCanvas.width, pointsCanvas.height);
      pointsPanel.classList.remove('is-waiting');
      return;
    }
    const sheet = assets.pointMapSheet(targetKey(target));
    // Until the sheet is decoded the previous tile stays, dimmed.
    pointsPanel.classList.toggle('is-waiting', sheet === null);
    if (!sheet) return;
    const pointTile = scene.point_map_tile_size;
    pointsContext.drawImage(sheet, column * pointTile, row * pointTile,
                            pointTile, pointTile, 0, 0, pointTile, pointTile);
  };
  const scheduleRender = perAnimationFrame(render);

  const applyTarget = () => {
    const active = effectiveTarget();
    for (const [key, button] of swatches) {
      button.setAttribute(
          'aria-pressed',
          String(selectedTarget !== null && targetKey(selectedTarget) === key));
      button.classList.toggle('is-active',
                              active !== null && targetKey(active) === key);
    }
    scheduleRender();
  };

  /** @param {number|string} target */
  const toggleSelection = (target) => {
    selectedTarget = selectedTarget === target ? null : target;
    applyTarget();
  };

  /**
   * @param {{x: number, y: number}} pixel
   * @return {?Target} Target under a video pixel at the current frame.
   */
  const targetAt = ({x, y}) => {
    if (!assets || !assets.maskFrames) return null;
    const label =
        assets.maskFrames[clock.frameIndex][y * scene.rgb_tile_size + x];
    return label > 0 ? label : BACKGROUND_TARGET;
  };

  /**
   * @param {!PointerEvent} event
   * @return {{x: number, y: number}} Video pixel under the pointer.
   */
  const pixelAt = (event) => {
    const bounds = videoCanvas.getBoundingClientRect();
    const size = scene.rgb_tile_size;
    const toPixel = (offset, extent) => Math.max(
        0, Math.min(size - 1, Math.floor((offset / Math.max(1, extent)) * size)));
    return {
      x: toPixel(event.clientX - bounds.left, bounds.width),
      y: toPixel(event.clientY - bounds.top, bounds.height),
    };
  };

  // Objects move under a resting pointer, so this also runs on every frame.
  const updateHover = () => {
    if (!isPointerInside) return;
    const nextTarget = targetAt(pointerPixel);
    if (nextTarget === hoveredTarget) return;
    hoveredTarget = nextTarget;
    applyTarget();
  };

  videoCanvas.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    pointerPixel = pixelAt(event);
    isPointerInside = true;
    updateHover();
  });
  videoCanvas.addEventListener('pointerleave', (event) => {
    if (event.pointerType === 'touch') return;
    isPointerInside = false;
    hoveredTarget = null;
    applyTarget();
  });
  // Touch has no hover: a tap toggles the object (or background) under it.
  videoCanvas.addEventListener('pointerup', (event) => {
    if (event.pointerType !== 'touch') return;
    const target = targetAt(pixelAt(event));
    if (target !== null) toggleSelection(target);
  });

  clock.addEventListener('frame', () => {
    updateHover();
    scheduleRender();
  });

  const onAssetChange = () => {
    loadingStatus.hidden = assets.isBaseReady;
    updateHover();
    scheduleRender();
  };
  /** @param {!Error} error */
  const onAssetError = (error) => {
    showPanelNotice(videoPanel,
                    `The data of this demo could not be loaded: ${error.message}`);
    throw error;
  };

  const buildSwatches = () => {
    swatches = new Map();
    const objectButtons = scene.objects.map((object, index) => {
      const number = String(index + 1);
      const button = createSwatch(number, `Object ${number}`,
                                  `rgb(${object.color.join(' ')})`);
      button.addEventListener('click', () => toggleSelection(object.id));
      swatches.set(targetKey(object.id), button);
      return button;
    });
    const backgroundButton = createSwatch('Background', 'Background', null);
    backgroundButton.addEventListener(
        'click', () => toggleSelection(BACKGROUND_TARGET));
    swatches.set(BACKGROUND_TARGET, backgroundButton);
    swatchContainer.replaceChildren(...objectButtons, backgroundButton);
  };

  /** @param {number} index */
  const selectScene = (index) => {
    assets?.dispose();
    clearPanelNotice(videoPanel);
    scene = scenes[index];
    if (!scene.objects.length) throw new Error(`${scene.slug} has no objects`);
    colorTable = buildColorTable(scene.objects);
    setSquareCanvasSize(videoCanvas, scene.rgb_tile_size);
    setSquareCanvasSize(maskCanvas, scene.rgb_tile_size);
    setSquareCanvasSize(pointsCanvas, scene.point_map_tile_size);
    maskImage = maskContext.createImageData(scene.rgb_tile_size,
                                            scene.rgb_tile_size);
    for (const [context, canvas] of [[videoContext, videoCanvas],
                                     [pointsContext, pointsCanvas]]) {
      context.fillStyle = PANEL_BACKGROUND;
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    // Start with the first object picked, so the 3D side is never empty.
    selectedTarget = scene.objects[0].id;
    hoveredTarget = null;
    isPointerInside = false;
    buildSwatches();
    loadingStatus.hidden = false;
    assets = new SceneAssets(scene, manifest.frame_count, onAssetChange,
                             onAssetError);
    applyTarget();
    showSceneStart(clock);
  };

  const selector = new SceneSelector(
      requireElement(root, '[data-role="scene-selector"]'), scenes,
      {label: 'Object motion scene', onSelect: selectScene});
  selector.select(0);
  startDemoPlayback(clock);
}
